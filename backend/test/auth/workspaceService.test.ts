import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test', defaults: {} } }));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/middleware/resolveWorkspace', () => ({ invalidateWorkspaceContextCache: vi.fn() }));

import * as ws from '../../src/modules/workspace/workspace.service';

const use = (r: (c: FakeCall) => FakeResult | undefined) => (fake = createFakeSupabase((c) => r(c) ?? { data: null }));
beforeEach(() => use(() => undefined));

describe('acceptInvite (AW-06)', () => {
  it('passes the caller\'s email to the transactional RPC', async () => {
    use((c) => (c.table === 'accept_workspace_invite' ? { data: [{ workspace_id: 'w1', already_member: false }] } : undefined));
    expect(await ws.acceptInvite('tok', 'u1', 'me@x.co')).toEqual({ workspaceId: 'w1', alreadyMember: false });
    expect((fake.calls[0].payload as any).p_user_email).toBe('me@x.co');
  });

  it.each(['INVITE_INVALID', 'INVITE_EMAIL_MISMATCH'])('answers %s with one generic 400', async (message) => {
    use((c) => (c.table === 'accept_workspace_invite' ? { error: { message } } : undefined));
    await expect(ws.acceptInvite('tok', 'u1', 'me@x.co')).rejects.toMatchObject({ status: 400, message: 'This invite is invalid or has expired.' });
  });
});

describe('role / ownership (AW-07)', () => {
  it('refuses to change the owner\'s role', async () => {
    use((c) => (c.table === 'workspaces' ? { data: { owner_user_id: 'owner1' } } : undefined));
    await expect(ws.updateMemberRole('w1', 'owner1', 'member', 'actor')).rejects.toMatchObject({ status: 409 });
    expect(fake.calls.some((c) => c.table === 'workspace_members' && c.op === 'update')).toBe(false);
  });

  it('maps transfer errors', async () => {
    use((c) => (c.table === 'transfer_workspace_ownership' ? { error: { message: 'NEW_OWNER_INVALID' } } : undefined));
    await expect(ws.transferOwnership('w1', 'x', 'y')).rejects.toMatchObject({ status: 400 });
    use((c) => (c.table === 'transfer_workspace_ownership' ? { error: { message: 'NOT_OWNER' } } : undefined));
    await expect(ws.transferOwnership('w1', 'x', 'y')).rejects.toMatchObject({ status: 403 });
  });

  it('team progress comes from the SQL aggregate', async () => {
    use((c) => (c.table === 'workspace_team_progress' ? { data: [{ team_average: '61.5', member_count: 120 }] } : undefined));
    expect(await ws.getAggregateTeamProgress('w1')).toEqual({ teamAverage: 61.5, memberCount: 120 });
  });
});
