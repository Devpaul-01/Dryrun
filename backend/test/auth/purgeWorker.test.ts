import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
const deleteUser = vi.fn();
vi.mock('../../src/config/supabase', () => ({
  supabaseAdmin: () => ({ ...fake.client, from: fake.client.from.bind(fake.client), rpc: fake.client.rpc.bind(fake.client), auth: { admin: { deleteUser } } }),
}));
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test', defaults: {} } }));
vi.mock('../../src/lib/redisLock', () => ({ withRedisLock: async (_k: string, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }) }));
const cancelSubscription = vi.fn();
vi.mock('../../src/modules/billing/billing.service', () => ({ cancelSubscription: (...a: unknown[]) => cancelSubscription(...a) }));

import { purgeSoftDeletedAccountsHandler } from '../../src/jobs/workers/purgeSoftDeletedAccounts.worker';

function setup(rpc: (userId: string) => { error?: { message: string } }) {
  fake = createFakeSupabase((c: FakeCall) => {
    if (c.table === 'users') return { data: [{ id: 'u1' }, { id: 'u2' }] };
    if (c.table === 'workspaces') return { data: [{ id: 'w1' }] };
    if (c.table === 'purge_account') return rpc((c.payload as any).p_user_id);
    return { data: null };
  });
}
const rpcFor = (id: string) => fake.calls.filter((c) => c.op === 'rpc' && (c.payload as any).p_user_id === id);

beforeEach(() => {
  vi.clearAllMocks();
  deleteUser.mockResolvedValue({ error: null });
  cancelSubscription.mockResolvedValue(undefined);
});

describe('purgeSoftDeletedAccountsHandler (AW-01)', () => {
  it('purges via the transactional RPC, then removes the auth user', async () => {
    setup(() => ({}));
    await purgeSoftDeletedAccountsHandler({} as any);
    expect(rpcFor('u1')).toHaveLength(1);
    expect(deleteUser).toHaveBeenCalledWith('u1');
    expect(deleteUser).toHaveBeenCalledWith('u2');
    expect(cancelSubscription).toHaveBeenCalledWith('w1');
  });

  it('keeps going after one account fails, does not delete that auth user, and fails the job', async () => {
    setup((id) => (id === 'u1' ? { error: { message: 'fk violation' } } : {}));
    await expect(purgeSoftDeletedAccountsHandler({} as any)).rejects.toThrow(/1 account/);
    expect(deleteUser).not.toHaveBeenCalledWith('u1');
    expect(deleteUser).toHaveBeenCalledWith('u2');
  });

  it('skips (without failing) a blocked owner and does not touch the auth user', async () => {
    setup((id) => (id === 'u1' ? { error: { message: 'PURGE_BLOCKED' } } : {}));
    await expect(purgeSoftDeletedAccountsHandler({} as any)).resolves.toBeUndefined();
    expect(deleteUser).not.toHaveBeenCalledWith('u1');
  });

  it('treats an already-deleted auth user as success but surfaces other auth errors', async () => {
    setup(() => ({}));
    deleteUser.mockResolvedValueOnce({ error: { message: 'User not found' } }).mockResolvedValueOnce({ error: { message: 'boom' } });
    await expect(purgeSoftDeletedAccountsHandler({} as any)).rejects.toThrow(/1 account/);
  });
});
