import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/asyncHandler';
import { validate } from '../../middleware/validate';
import { entitlement } from '../../middleware/entitlement';
import { canStartSession } from '../billing/entitlements';
import { messageRateLimit } from '../../middleware/rateLimit';
import { fetchCursorPage } from '../../lib/cursorPagination';
import { supabaseAdmin } from '../../config/supabase';
import { ApiError } from '../../lib/apiError';
import { withIdempotency } from '../../lib/idempotency';
import { createHash } from 'crypto';
import * as sessionService from './session.service';
import * as debriefService from '../coaching/debrief.service';
import * as scoringService from '../coaching/scoring.service';
import { createSessionSchema, sendMessageSchema, renameSessionSchema, listSessionsQuerySchema, messagesQuerySchema, attachmentsSchema, goalTypeEnum } from './session.schemas';
import { cached, cacheKeys, cacheTags, CACHE_TTL } from '../../config/cache';
import { fetchMessagesPage } from '../../lib/messagesPagination';

const router = Router();

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
function readIdempotencyKey(header: unknown): string | undefined {
  if (typeof header !== 'string' || header.length === 0) return undefined;
  if (header.length > MAX_IDEMPOTENCY_KEY_LENGTH) throw ApiError.badRequest('Idempotency-Key is too long.');
  return header;
}
const hashBody = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

router.post(
  '/',
  entitlement(canStartSession),
  validate({ body: createSessionSchema }),
  asyncHandler(async (req, res) => {
    // AUDIT FIX (PS-06): an optional Idempotency-Key makes a double tap / network retry return the
    // first session instead of creating (and billing) a second one.
    const idempotencyKey = readIdempotencyKey(req.headers['idempotency-key']);
    const session = await withIdempotency(
      idempotencyKey,
      `create_session:${req.user!.id}`,
      () =>
        sessionService.createSession({
          userId: req.user!.id,
          workspaceId: req.workspace!.id,
          scenarioType: req.body.scenario_type,
          pressureModifiers: req.body.pressure_modifiers,
          difficultyOverride: req.body.difficulty_override,
          personaId: req.body.persona_id,
          goal: req.body.goal ? { goalType: req.body.goal.goal_type, customText: req.body.goal.custom_text } : undefined,
        }),
      { requestHash: hashBody(req.body) }
    );
    res.status(201).json({ session });
  })
);

router.get(
  '/',
  validate({ query: listSessionsQuerySchema }),
  asyncHandler(async (req, res) => {
    const { cursor, limit, archived, scenario_type, search } = req.query as unknown as z.infer<typeof listSessionsQuerySchema>;

    // Cache only the common "just opened the list" shape: no cursor, no
    // search, no scenario filter, default limit. Any filter/pagination
    // beyond that is cheap enough uncached and combinatorially unbounded
    // (search text especially) — not worth a cache key per filter combo.
    const isCacheableFirstPage = !cursor && !scenario_type && !search;

    const fetchPage = () =>
      fetchCursorPage(
        supabaseAdmin(),
        'practice_sessions',
        (q) => {
          let query = q
            .select('id, title, scenario_type, status, archived_at, created_at, completed_at')
            .eq('user_id', req.user!.id)
            .eq('workspace_id', req.workspace!.id);
          query = archived ? query.not('archived_at', 'is', null) : query.is('archived_at', null);
          if (scenario_type) query = query.eq('scenario_type', scenario_type);
          if (search) query = query.textSearch('search_vector', search);
          return query as any;
        },
        { cursor, limit }
      );

    const page = isCacheableFirstPage
      ? await cached(
          cacheKeys.sessionsFirstPage(req.workspace!.id, req.user!.id, !!archived, limit),
          { ttlSeconds: CACHE_TTL.LIST_MINUTES_2, tags: [cacheTags.sessionsUserWorkspace(req.workspace!.id, req.user!.id)] },
          fetchPage
        )
      : await fetchPage();

    res.json(page);
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const session = await sessionService.getSessionById(req.params.id, req.workspace!.id, req.user!.id);
    // PS-09: the latest persisted meters, so a resumed session does not reset to the persona's seed values.
    const live_state = await sessionService.getLiveState(req.params.id);
    res.json({ session, live_state });
  })
);

router.patch(
  '/:id',
  validate({ body: renameSessionSchema }),
  asyncHandler(async (req, res) => {
    const session = await sessionService.renameSession(req.params.id, req.workspace!.id, req.user!.id, req.body.title);
    res.json({ session });
  })
);

router.post(
  '/:id/archive',
  asyncHandler(async (req, res) => {
    await sessionService.setArchived(req.params.id, req.workspace!.id, req.user!.id, true);
    res.json({ success: true });
  })
);

router.post(
  '/:id/unarchive',
  asyncHandler(async (req, res) => {
    await sessionService.setArchived(req.params.id, req.workspace!.id, req.user!.id, false);
    res.json({ success: true });
  })
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    await sessionService.deleteSession(req.params.id, req.workspace!.id, req.user!.id);
    res.json({ success: true });
  })
);

// Deliberately absent, by design (architecture doc §9.2):
//   PATCH /sessions/:id/messages/:messageId          (edit message)
//   POST  /sessions/:id/messages/:messageId/regenerate (regenerate response)
// Both were explicitly rejected — they would let a user retroactively
// rewrite what was actually said, undermining the honest-practice-record
// value the whole coaching/debrief/skill-trend system depends on.

router.post(
  '/:id/messages',
  messageRateLimit,
  validate({ body: sendMessageSchema }),
  asyncHandler(async (req, res) => {
    // FIX (audit finding H1): the atomic sequence-index allocation
    // (session.service.ts's nextSequenceIndex) prevents the two-writers-
    // collide race from ever corrupting sequence_index, but a genuine
    // client retry of an ALREADY-SUCCEEDED send (the realistic trigger on
    // a flaky mobile connection — a slow/dropped response before the
    // client saw the first attempt's result) would, without this,
    // correctly succeed a SECOND time and record the message twice. An
    // Idempotency-Key header, mirroring the exact pattern POST /playbooks
    // already uses, lets a genuine retry return the original result
    // instead of re-sending. Fully backward compatible: withIdempotency
    // is a no-op passthrough when no key is supplied, so existing clients
    // that don't send this header see no behavior change.
    const idempotencyKey = readIdempotencyKey(req.headers['idempotency-key']);
    // PS-02: the key is scoped to the user AND the session and bound to the request body; the
    // claim is heartbeat-extended while the (possibly slow) AI turn runs. The key doubles as the
    // persisted client_message_id, so a re-send after an app restart is deduplicated (PS-14).
    const result = await withIdempotency(
      idempotencyKey,
      `send_session_message:${req.user!.id}:${req.params.id}`,
      () =>
        sessionService.sendMessage({
          sessionId: req.params.id,
          workspaceId: req.workspace!.id,
          userId: req.user!.id,
          content: req.body.content,
          attachmentUploadIds: req.body.attachment_upload_ids,
          clientMessageId: idempotencyKey,
        }),
      { requestHash: hashBody({ c: req.body.content, a: req.body.attachment_upload_ids }), maxWaitMs: 120_000 }
    );
    res.json(result);
  })
);

router.get(
  '/:id/messages',
  validate({ query: messagesQuerySchema }),
  asyncHandler(async (req, res) => {
    await sessionService.getSessionById(req.params.id, req.workspace!.id, req.user!.id); // 404s if not found or not owned by the caller
    const { cursor, limit } = req.query as unknown as z.infer<typeof messagesQuerySchema>;

    // Deliberately NOT cached: an active session's messages change on
    // every sendMessage() turn (two new rows per turn), which would mean
    // invalidating this on the hottest write path in the product for a
    // read that's already a cheap indexed query
    // (idx_session_messages_session_seq). Pagination is the actual fix
    // for "don't load the whole transcript every time" — a cache would
    // add invalidation surface without solving a real cost problem here.
    const page = await fetchMessagesPage(
      supabaseAdmin(),
      req.params.id,
      { cursor, limit },
      'id, role, content, sequence_index, created_at'
    );
    res.json(page);
  })
);

router.post(
  '/:id/end',
  asyncHandler(async (req, res) => {
    const result = await sessionService.endSession(req.params.id, req.workspace!.id, req.user!.id);
    res.json(result);
  })
);

router.post(
  '/:id/continue',
  asyncHandler(async (req, res) => {
    const result = await sessionService.continueSession(req.params.id, req.workspace!.id, req.user!.id);
    res.json(result);
  })
);

router.get(
  '/:id/debrief',
  asyncHandler(async (req, res) => {
    const debrief = await debriefService.getDebrief(req.params.id, req.workspace!.id, req.user!.id);
    res.json({ debrief });
  })
);

router.get(
  '/:id/replay',
  asyncHandler(async (req, res) => {
    const replay = await debriefService.getReplay(req.params.id, req.workspace!.id, req.user!.id);
    res.json(replay);
  })
);

const exportQuerySchema = z.object({
  format: z.enum(['json', 'text']).optional().default('json'),
});

/**
 * Exports one session's full transcript, persona, goal, debrief, and
 * skill scores. Synchronous (unlike GET /user/export's queued full-
 * account export) since a single session's data is small and the user is
 * actively waiting on it. `?format=text` returns a plain-text transcript
 * with a Content-Disposition download header; the default `json` returns
 * the structured payload as a normal API response (no download header —
 * left to the frontend to decide whether to trigger a file save).
 */
router.get(
  '/:id/export',
  validate({ query: exportQuerySchema }),
  asyncHandler(async (req, res) => {
    const { format } = req.query as unknown as z.infer<typeof exportQuerySchema>;
    const payload = await debriefService.exportSessionData(req.params.id, req.workspace!.id, req.user!.id);

    if (format === 'text') {
      const text = debriefService.renderSessionExportAsText(payload);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="session-${req.params.id}.txt"`);
      res.send(text);
      return;
    }

    // FIX (BACKEND_API_RECOMMENDATIONS.md finding R4): Content-Disposition
    // was previously set unconditionally, including here on the default
    // JSON branch — meaningless for a typed fetch()/API client (the
    // header signals a browser-navigation download, which a programmatic
    // JSON consumer neither triggers nor benefits from), and Expo/React
    // Native has no browser download mechanism to piggyback on regardless.
    // Left on the text branch above, where a genuine file download is the
    // actual intent.
    res.json(payload);
  })
);

router.post(
  '/:id/retry',
  entitlement(canStartSession),
  asyncHandler(async (req, res) => {
    const retry = await sessionService.retrySession(req.params.id, req.workspace!.id, req.user!.id);
    res.status(201).json({ session: retry });
  })
);

router.get(
  '/:id/comparison',
  asyncHandler(async (req, res) => {
    const { data: retrySession } = await supabaseAdmin()
      .from('practice_sessions')
      .select('id, user_id, retry_of_session_id')
      .eq('id', req.params.id)
      .eq('workspace_id', req.workspace!.id)
      .single();
    if (!retrySession) throw ApiError.notFound('Session not found.');
    if (retrySession.user_id !== req.user!.id) {
      throw ApiError.forbidden('You can only view comparisons for your own sessions.');
    }
    if (!retrySession.retry_of_session_id) {
      throw ApiError.badRequest('This session is not a retry of another session.');
    }

    const { data: stored } = await supabaseAdmin()
      .from('session_retries')
      .select('comparison')
      .eq('retry_session_id', req.params.id)
      .maybeSingle();

    if (stored?.comparison) {
      res.json({ comparison: stored.comparison });
      return;
    }

    // Nothing computed yet — usually because scoreSessionSkills.worker.ts's
    // background trigger hasn't run yet (async scoring job still in
    // flight). Compute it now rather than returning null; returns null
    // itself only if the underlying scores genuinely aren't ready yet on
    // EITHER session, which the client can interpret as "check back soon."
    const computed = await scoringService.computeSessionComparison(req.params.id, req.workspace!.id);
    res.json({ comparison: computed });
  })
);

router.post(
  '/:id/goal',
  validate({
    // FIX (BACKEND_API_RECOMMENDATIONS.md finding R1): goal_type was
    // z.string() here — no enum check — while POST /sessions validates
    // the identical field via goalTypeEnum. A client could silently write
    // a goal_type the rest of the system (prompt builders' per-goal-type
    // criteria, scenario.config.ts's GOAL_TYPES) doesn't recognize, with
    // no 400. Now reuses the exact same enum.
    body: z.object({ goal_type: goalTypeEnum, custom_text: z.string().max(300).optional() }),
  }),
  asyncHandler(async (req, res) => {
    // SECURITY FIX: this route previously had NO authorization check on
    // session_id at all — not workspace-scoped, not user-scoped — meaning
    // any authenticated user could set the goal on any session in the
    // entire system by ID. getSessionById enforces both.
    const session = await sessionService.getSessionById(req.params.id, req.workspace!.id, req.user!.id);
    // PS-13: a goal can only be set while the session is live, and changing it resets the
    // achieved flag (the old goal's achievement says nothing about the new one).
    if (session.status !== 'active') throw ApiError.conflict('This session has already ended.');

    const { error } = await supabaseAdmin().from('session_goals').upsert(
      { session_id: req.params.id, goal_type: req.body.goal_type, custom_text: req.body.custom_text ?? null, goal_achieved: null },
      { onConflict: 'session_id' }
    );
    if (error) throw ApiError.internal('Failed to save goal.');
    res.json({ success: true });
  })
);

router.post(
  '/:id/attachments',
  validate({ body: attachmentsSchema }),
  asyncHandler(async (req, res) => {
    const session = await sessionService.getSessionById(req.params.id, req.workspace!.id, req.user!.id);
    if (session.status !== 'active') throw ApiError.conflict('Attachments can only be added to an active session.');
    await sessionService.assertUsableAttachments(req.body.upload_ids, req.workspace!.id, req.user!.id);

    // Attach to a lightweight system message marking the share point in the
    // transcript, so replay can show exactly when a file was shared.
    //
    // FIX (audit finding H1): this used to independently re-implement the
    // exact same COUNT-based sequence_index race nextSequenceIndex() had —
    // not even reusing that function, a second, separately-racy copy of
    // the same anti-pattern. Now calls the shared, atomic
    // sessionService.nextSequenceIndex() instead of duplicating the logic.
    const { data: marker } = await supabaseAdmin()
      .from('session_messages')
      .insert({
        session_id: req.params.id,
        role: 'system',
        content: 'Attachment shared.',
        sequence_index: await sessionService.nextSequenceIndex(req.params.id),
      })
      .select('id')
      .single();

    await supabaseAdmin()
      .from('session_message_attachments')
      .insert(req.body.upload_ids.map((uploadId: string) => ({ message_id: marker!.id, upload_id: uploadId })));

    res.status(201).json({ success: true });
  })
);

router.get(
  '/:id/attachments',
  asyncHandler(async (req, res) => {
    // SECURITY FIX: this route previously had NO authorization check on
    // session_id — not workspace-scoped, not user-scoped — meaning any
    // authenticated user in the system could enumerate attachment
    // metadata for any session ID, regardless of workspace membership.
    await sessionService.getSessionById(req.params.id, req.workspace!.id, req.user!.id);

    const { data } = await supabaseAdmin()
      .from('session_message_attachments')
      .select('upload_id, message_id, uploads(original_filename, mime_type, size_bytes)')
      .in(
        'message_id',
        (
          await supabaseAdmin().from('session_messages').select('id').eq('session_id', req.params.id)
        ).data?.map((m) => m.id) ?? []
      );
    res.json({ attachments: data ?? [] });
  })
);

export default router;
