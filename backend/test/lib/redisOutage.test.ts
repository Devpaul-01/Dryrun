import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase } from '../helpers/fakeSupabase';

// Nothing listens on port 1: this is a real "Redis is down" — no mocks of ioredis.
process.env.REDIS_URL = 'redis://127.0.0.1:1';
process.env.REDIS_COMMAND_TIMEOUT_MS = '300';

const fake = createFakeSupabase((c) => {
  if (c.table === 'workspace_members') return { data: { role: 'member', status: 'active', workspaces: { id: 'w1', name: 'W' } } };
  if (c.table === 'system_config') return { data: { value: true } };
  return { data: null };
});
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => ({ from: fake.client.from.bind(fake.client), rpc: fake.client.rpc.bind(fake.client) }) }));

import { redisApi } from '../../src/config/redis';
import { isRedisUnavailableError } from '../../src/lib/redisErrors';
import { resolveWorkspace } from '../../src/middleware/resolveWorkspace';
import { getConfig } from '../../src/config/systemConfig';
import { errorHandler } from '../../src/middleware/errorHandler';
import { checkAndReserveBudget } from '../../src/modules/ai/fallbackChain';

const WS = '11111111-1111-1111-1111-111111111111';

afterAll(() => {
  redisApi().disconnect();
});

describe('Redis outage (AW-11)', () => {
  it('a command against an unreachable Redis fails fast instead of hanging', async () => {
    const started = Date.now();
    const err = await redisApi().get('k').then(() => null, (e) => e);
    expect(err).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(isRedisUnavailableError(err)).toBe(true);
  });

  it('resolveWorkspace serves from the database when Redis is down', async () => {
    const req: any = { user: { id: 'u1', current_workspace_id: 'w1' }, headers: {} };
    const started = Date.now();
    const next = vi.fn();
    await resolveWorkspace(req, {} as any, next);
    expect(next).toHaveBeenCalledWith();
    expect(req.workspace).toMatchObject({ id: 'w1', role: 'member' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('getConfig reads the database when Redis is down', async () => {
    await expect(getConfig('payment_enforcement_enabled', false)).resolves.toBe(true);
  });

  it('the AI budget guard fails open (and does not hang) when Redis is down', async () => {
    await expect(checkAndReserveBudget(WS)).resolves.toBeUndefined();
  });

  it('errorHandler turns a Redis error into a retryable 503', () => {
    const res: any = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
    errorHandler(new Error('Command timed out'), { requestId: 'r' } as any, res, vi.fn());
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.set).toHaveBeenCalledWith('Retry-After', '5');
  });
});
