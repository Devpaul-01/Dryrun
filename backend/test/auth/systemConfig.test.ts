import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';
import { createFakeSupabase } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => ({ from: fake.client.from.bind(fake.client), rpc: fake.client.rpc.bind(fake.client) }) }));
const del = vi.fn();
vi.mock('../../src/config/redis', () => ({ redisApi: () => ({ del: (...a: unknown[]) => del(...a), get: vi.fn(), set: vi.fn() }) }));
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', defaults: { paymentEnforcementEnabled: false } } }));

import { setConfig, parseConfigValue } from '../../src/config/systemConfig';

describe('system config validation (AW-12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fake = createFakeSupabase(() => ({ data: false }));
    del.mockResolvedValue(1);
  });

  it('rejects unknown keys and wrongly-typed values before touching the database', async () => {
    await expect(setConfig('made_up_flag', true, 'u1')).rejects.toMatchObject({ status: 400 });
    await expect(setConfig('payment_enforcement_enabled', 'yes', 'u1')).rejects.toMatchObject({ status: 400 });
    expect(() => parseConfigValue('payment_enforcement_enabled', 1)).toThrow();
    expect(fake.calls).toHaveLength(0);
  });

  it('writes through the audited RPC, returns the previous value, and still succeeds if cache invalidation fails', async () => {
    del.mockRejectedValue(new Error('Command timed out'));
    const res = await setConfig('payment_enforcement_enabled', true, 'u1');
    expect(res.previous).toBe(false);
    const call = fake.calls.find((c) => c.op === 'rpc');
    expect(call?.table).toBe('set_system_config');
    expect(call?.payload).toEqual({ p_key: 'payment_enforcement_enabled', p_value: true, p_actor: 'u1' });
  });

  it('surfaces a database error instead of reporting success', async () => {
    fake = createFakeSupabase(() => ({ error: { message: 'x' } }));
    await expect(setConfig('payment_enforcement_enabled', true, 'u1')).rejects.toMatchObject({ status: 500 });
  });
});

describe('set_system_config (AW-12, real Postgres)', () => {
  let client: Client;
  beforeAll(async () => {
    client = await createFreshTestDb();
  }, 30000);
  afterAll(async () => dropTestDb(client));

  it('upserts the value and records an audit row with old and new values, atomically', async () => {
    const U = '00000000-0000-0000-0000-0000000000b1';
    await client.query(`insert into auth.users (id, email) values ($1,'b@x.co')`, [U]);
    await client.query(`insert into users (id, email) values ($1,'b@x.co')`, [U]);

    const first = await client.query(`select set_system_config('payment_enforcement_enabled','true'::jsonb,$1) as old`, [U]);
    expect(first.rows[0].old).toBe(false);
    const again = await client.query(`select set_system_config('payment_enforcement_enabled','false'::jsonb,$1) as old`, [U]);
    expect(again.rows[0].old).toBe(true);

    const audit = await client.query(`select metadata from audit_log where action='system_config_changed' order by created_at`);
    expect(audit.rows.map((r) => r.metadata)).toEqual([
      { key: 'payment_enforcement_enabled', old_value: false, new_value: true },
      { key: 'payment_enforcement_enabled', old_value: true, new_value: false },
    ]);
    const cfg = await client.query(`select value, updated_by from system_config where key='payment_enforcement_enabled'`);
    expect(cfg.rows[0]).toEqual({ value: false, updated_by: U });
  });
});
