import { Router } from 'express';
import { asyncHandler } from '../../lib/asyncHandler';
import { validate } from '../../middleware/validate';
import { requireRole } from '../../middleware/requireRole';
import * as workspaceService from './workspace.service';
import { updateWorkspaceSchema, createInviteSchema, updateMemberRoleSchema, transferOwnershipSchema, switchWorkspaceSchema, listMembersQuerySchema } from './workspace.schemas';
import { z } from 'zod';
import { ApiError } from '../../lib/apiError';
import { supabaseAdmin } from '../../config/supabase';
import { fetchCursorPage } from '../../lib/cursorPagination';

const router = Router();

/**
 * FIX (CRIT-8): powers a workspace switcher — see
 * workspace.service.ts#listMyWorkspaces for the full rationale. Mounted
 * at the bare '/workspaces' root (app.ts mounts this router at
 * /api/v1/workspaces), alongside the existing '/current/*' routes.
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const workspaces = await workspaceService.listMyWorkspaces(req.user!.id);
    res.json({ workspaces });
  })
);

router.get(
  '/current',
  asyncHandler(async (req, res) => {
    const workspace = await workspaceService.getCurrentWorkspace(req.workspace!.id);
    res.json({ workspace });
  })
);

/**
 * FEATURE (audit finding L3): makes a workspace the caller's persisted
 * default (users.current_workspace_id), so future requests with no
 * explicit x-workspace-id header resolve into it — see
 * workspace.service.ts's switchCurrentWorkspace for the full rationale.
 * No role gate: switching your own default workspace is a personal
 * navigation preference, not a privileged workspace-wide mutation, so any
 * active member (not just owner/admin) may do this for themselves.
 */
router.post(
  '/current/switch',
  validate({ body: switchWorkspaceSchema }),
  asyncHandler(async (req, res) => {
    const workspace = await workspaceService.switchCurrentWorkspace(req.user!.id, req.body.workspace_id);
    res.json({ workspace });
  })
);

router.patch(
  '/current',
  requireRole('owner', 'admin'),
  validate({ body: updateWorkspaceSchema }),
  asyncHandler(async (req, res) => {
    const workspace = await workspaceService.updateWorkspace(req.workspace!.id, req.body);
    res.json({ workspace });
  })
);

/**
 * FIX (HIGH-2, seat removal): this used to be a flat list hard-capped at
 * 500, justified by "seat-based billing already caps membership
 * economically" — that justification no longer holds once seats are
 * removed, so this now uses the same cursor-pagination pattern already
 * established for sessions/playbooks/personas/notifications/invoices.
 * Response shape changes from `{ members: [...] }` to
 * `{ items: [...], next_cursor }`.
 */
router.get(
  '/current/members',
  validate({ query: listMembersQuerySchema }),
  asyncHandler(async (req, res) => {
    // FIX (HIGH-7): excludes soft-deleted users — see scheduler.ts's
    // dispatchWeeklySummaries for the matching fix and full rationale.
    const page = await fetchCursorPage(
      supabaseAdmin(),
      'workspace_members',
      (q) =>
        q
          .select('id, user_id, role, status, joined_at, created_at, users!inner(email, display_name, deleted_at)')
          .eq('workspace_id', req.workspace!.id)
          .neq('status', 'removed')
          .is('users.deleted_at', null) as any,
      req.query as any
    );
    res.json(page);
  })
);

router.get(
  '/current/team-progress',
  requireRole('owner', 'admin'),
  asyncHandler(async (req, res) => {
    const progress = await workspaceService.getAggregateTeamProgress(req.workspace!.id);
    res.json({ progress });
  })
);

router.post(
  '/current/invites',
  requireRole('owner', 'admin'),
  validate({ body: createInviteSchema }),
  asyncHandler(async (req, res) => {
    const invite = await workspaceService.createInvite(req.workspace!.id, req.user!.id, req.body.email, req.body.role);
    res.status(201).json({ invite });
  })
);

router.post(
  '/invites/:token/accept',
  validate({ params: z.object({ token: z.string() }) }),
  asyncHandler(async (req, res) => {
    const result = await workspaceService.acceptInvite(req.params.token, req.user!.id, req.user!.email);
    res.json({ success: true, ...result });
  })
);

router.delete(
  '/current/members/:id',
  requireRole('owner', 'admin'),
  asyncHandler(async (req, res) => {
    await workspaceService.removeMember(req.workspace!.id, req.params.id, req.user!.id);
    res.json({ success: true });
  })
);

/**
 * FIX (MED-9): self-service leave — no role gate, since any active
 * member (not just owner/admin) may leave a workspace they don't own.
 * The owner-blocked case is enforced inside leaveWorkspace() itself.
 */
router.post(
  '/current/leave',
  asyncHandler(async (req, res) => {
    await workspaceService.leaveWorkspace(req.workspace!.id, req.user!.id);
    res.json({ success: true });
  })
);

router.patch(
  '/current/members/:id/role',
  requireRole('owner'),
  validate({ body: updateMemberRoleSchema }),
  asyncHandler(async (req, res) => {
    await workspaceService.updateMemberRole(req.workspace!.id, req.params.id, req.body.role, req.user!.id);
    res.json({ success: true });
  })
);

router.post(
  '/current/transfer-ownership',
  requireRole('owner'),
  validate({ body: transferOwnershipSchema }),
  asyncHandler(async (req, res) => {
    if (req.body.newOwnerUserId === req.user!.id) {
      throw ApiError.badRequest('You are already the owner.');
    }
    await workspaceService.transferOwnership(req.workspace!.id, req.body.newOwnerUserId, req.user!.id);
    res.json({ success: true });
  })
);

export default router;
