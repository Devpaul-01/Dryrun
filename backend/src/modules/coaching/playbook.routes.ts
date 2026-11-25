import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/asyncHandler';
import { validate } from '../../middleware/validate';
import { entitlement } from '../../middleware/entitlement';
import { canGeneratePlaybook } from '../billing/entitlements';
import { expensiveActionRateLimit, publicReadRateLimit } from '../../middleware/rateLimit';
import { withIdempotency } from '../../lib/idempotency';
import * as playbookService from './playbook.service';
import { supabaseAdmin } from '../../config/supabase';
import { fetchCursorPage } from '../../lib/cursorPagination';

/**
 * Split out of the original coaching.routes.ts (item #14, router
 * refactoring) — playbooks, badges, skill-trend, and curriculum were four
 * genuinely distinct sub-concerns bundled into one 176-line file. All
 * four split files are still mounted under the same /api/v1 prefix in
 * app.ts, so the public route paths are unchanged; this is purely an
 * internal file-organization change.
 */
const router = Router();

const generatePlaybookSchema = z
  .object({
    persona_id: z.string().uuid().optional(),
    session_id: z.string().uuid().optional(),
    title: z.string().max(200).optional(),
  })
  .refine((v) => v.persona_id || v.session_id, { message: 'Provide a session_id or persona_id.' });

const listPlaybooksQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().min(1).max(100).optional(),
});

/**
 * FIX (audit finding H3): this endpoint was previously fully unbounded —
 * no .limit() at all — despite lib/cursorPagination.ts's own header
 * comment already documenting "personas, invoices" (and, by the same
 * reasoning, playbooks) as endpoints meant to be cursor-paginated. A
 * workspace that generates playbooks over time had no cap and no way to
 * page through its list. Now uses the same fetchCursorPage helper GET
 * /sessions and GET /notifications already use — response shape changes
 * from `{ playbooks: [...] }` to `{ items: [...], next_cursor }`, a
 * deliberate breaking change made now (before any frontend consumes this
 * endpoint) rather than after, per the roadmap's explicit sequencing note.
 */
router.get(
  '/playbooks',
  validate({ query: listPlaybooksQuerySchema }),
  asyncHandler(async (req, res) => {
    const page = await fetchCursorPage(
      supabaseAdmin(),
      'playbooks',
      (q) => q.select('id, title, created_at, share_token').eq('workspace_id', req.workspace!.id) as any,
      req.query as any
    );
    res.json(page);
  })
);

router.post(
  '/playbooks',
  expensiveActionRateLimit,
  entitlement(canGeneratePlaybook),
  validate({ body: generatePlaybookSchema }),
  asyncHandler(async (req, res) => {
    const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
    const playbook = await withIdempotency(idempotencyKey, 'generate_playbook', () =>
      playbookService.generatePlaybook({
        workspaceId: req.workspace!.id,
        userId: req.user!.id,
        // AUDIT FIX (PF-11): the API contract is snake_case; the service input is camelCase.
        personaId: req.body.persona_id,
        sessionId: req.body.session_id,
        title: req.body.title,
      })
    );
    res.status(201).json({ playbook });
  })
);

router.get(
  '/playbooks/:id',
  asyncHandler(async (req, res) => {
    const playbook = await playbookService.getPlaybookById(req.params.id, req.workspace!.id);
    res.json({ playbook });
  })
);

router.get(
  '/playbooks/:id/versions',
  asyncHandler(async (req, res) => {
    const versions = await playbookService.listPlaybookVersions(req.params.id, req.workspace!.id);
    res.json({ versions });
  })
);

router.post(
  '/playbooks/:id/regenerate',
  expensiveActionRateLimit,
  entitlement(canGeneratePlaybook),
  asyncHandler(async (req, res) => {
    const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
    const playbook = await withIdempotency(idempotencyKey, `regenerate_playbook:${req.params.id}`, () =>
      playbookService.regeneratePlaybook(req.params.id, req.workspace!.id)
    );
    res.json({ playbook });
  })
);

router.post(
  '/playbooks/:id/share',
  validate({ body: z.object({ attribution_enabled: z.boolean().default(true) }) }),
  asyncHandler(async (req, res) => {
    const result = await playbookService.sharePlaybook(req.params.id, req.workspace!.id, req.body.attribution_enabled);
    res.json(result);
  })
);

router.delete(
  '/playbooks/:id/share',
  asyncHandler(async (req, res) => {
    await playbookService.revokeShare(req.params.id, req.workspace!.id);
    res.json({ success: true });
  })
);

export default router;

/** Public, unauthenticated — mounted separately in app.ts under /public. */
export const publicPlaybookRouter = Router();
publicPlaybookRouter.get(
  '/playbooks/:token',
  publicReadRateLimit,
  asyncHandler(async (req, res) => {
    const playbook = await playbookService.getPublicPlaybook(req.params.token);
    res.json({ playbook });
  })
);
