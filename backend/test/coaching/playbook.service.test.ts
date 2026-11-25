import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));

const generatePlaybookContent = vi.fn();
vi.mock('../../src/modules/ai/ai.service', () => ({
  generatePlaybookContent: (...a: unknown[]) => generatePlaybookContent(...a),
}));

import { generatePlaybook, revokeShare, sharePlaybook } from '../../src/modules/coaching/playbook.service';

const CONTENT = {
  opening_message: 'hi',
  discovery_questions: ['q'],
  objection_responses: [],
  closing_cta: 'book',
  key_insight: 'insight',
};

function resolver(overrides: Partial<Record<string, (c: FakeCall) => unknown>> = {}) {
  return (call: FakeCall) => {
    const key = `${call.table}:${call.op}`;
    if (overrides[key]) return overrides[key]!(call) as any;
    if (key === 'practice_sessions:select')
      return { data: { id: 's1', persona_id: 'p1', persona_snapshot: { name: 'Dana' }, status: 'completed' } };
    if (key === 'session_messages:select')
      return { data: [{ role: 'user', content: 'hello' }, { role: 'buyer', content: 'hi' }] };
    if (key === 'create_playbook_with_version:rpc') return { data: 'pb-1' };
    if (key === 'playbooks:select')
      return { data: { id: 'pb-1', title: 'T', playbook_versions: { opening_message: 'hi' } } };
    return { data: null };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  generatePlaybookContent.mockResolvedValue(CONTENT);
});

describe('generatePlaybook (PF-11)', () => {
  it('uses the requested session, scoped to the caller\'s workspace and user', async () => {
    fake = createFakeSupabase(resolver());
    await generatePlaybook({ workspaceId: 'w1', userId: 'u1', sessionId: 's1' });

    const sessionQuery = fake.calls.find((c) => c.table === 'practice_sessions')!;
    expect(sessionQuery.filters).toContainEqual(['eq', 'id', 's1']);
    expect(sessionQuery.filters).toContainEqual(['eq', 'workspace_id', 'w1']);
    expect(sessionQuery.filters).toContainEqual(['eq', 'user_id', 'u1']);

    expect(generatePlaybookContent).toHaveBeenCalledWith(
      'w1',
      expect.objectContaining({ personaSnapshot: { name: 'Dana' }, bestTranscript: 'Founder: hello\nProspect: hi' })
    );
    const rpc = fake.calls.find((c) => c.op === 'rpc')!;
    expect(rpc.payload).toMatchObject({ p_source_session_id: 's1', p_persona_id: 'p1', p_workspace_id: 'w1' });
  });

  it('404s for a session that is not the caller\'s instead of reading it', async () => {
    fake = createFakeSupabase(resolver({ 'practice_sessions:select': () => ({ data: null }) }));
    await expect(generatePlaybook({ workspaceId: 'w1', userId: 'u1', sessionId: 'other' })).rejects.toMatchObject({ status: 404 });
    expect(generatePlaybookContent).not.toHaveBeenCalled();
  });

  it('refuses a session that is not completed', async () => {
    fake = createFakeSupabase(
      resolver({ 'practice_sessions:select': () => ({ data: { id: 's1', persona_id: null, persona_snapshot: {}, status: 'active' } }) })
    );
    await expect(generatePlaybook({ workspaceId: 'w1', userId: 'u1', sessionId: 's1' })).rejects.toMatchObject({ status: 400 });
  });

  it('requires a persona or a session', async () => {
    fake = createFakeSupabase(resolver());
    await expect(generatePlaybook({ workspaceId: 'w1', userId: 'u1' })).rejects.toMatchObject({ status: 400 });
  });

  it('scopes persona lookups to the workspace and excludes deleted personas', async () => {
    fake = createFakeSupabase(
      resolver({ 'personas:select': () => ({ data: null }) })
    );
    await expect(generatePlaybook({ workspaceId: 'w1', userId: 'u1', personaId: 'p-other' })).rejects.toMatchObject({ status: 404 });
    const q = fake.calls.find((c) => c.table === 'personas')!;
    expect(q.filters).toContainEqual(['eq', 'workspace_id', 'w1']);
    expect(q.filters.some((f) => f[0] === 'is' && f[1] === 'deleted_at')).toBe(true);
  });
});

describe('share / revoke (PF-13)', () => {
  it('404s when sharing a playbook that does not exist', async () => {
    fake = createFakeSupabase(() => ({ data: null }));
    await expect(sharePlaybook('nope', 'w1', true)).rejects.toMatchObject({ status: 404 });
  });

  it('keeps an existing share token stable', async () => {
    fake = createFakeSupabase((c) => (c.op === 'select' ? { data: { id: 'pb', share_token: 'stable' } } : { error: null }));
    await expect(sharePlaybook('pb', 'w1', false)).resolves.toEqual({ share_token: 'stable' });
  });

  it('404s when revoking a playbook that does not exist', async () => {
    fake = createFakeSupabase(() => ({ data: [] }));
    await expect(revokeShare('nope', 'w1')).rejects.toMatchObject({ status: 404 });
  });
});
