import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';

/**
 * Migration 0018: reconcile_successful_payment() is idempotent (BL-06) and
 * retires a workspace's stale past_due row on activation (BL-02).
 */
describe('reconcile_successful_payment() idempotency and past_due retirement', () => {
  let client: Client;
  let planId: string;

  beforeAll(async () => {
    client = await createFreshTestDb();
    planId = (await client.query(`select id from plans where key = 'pro'`)).rows[0].id;
  }, 30000);

  afterAll(async () => {
    await dropTestDb(client);
  });

  async function workspace() {
    return (await client.query(`insert into workspaces (name) values ('W') returning id`)).rows[0].id as string;
  }
  async function sub(workspaceId: string, status: string, ref: string | null = null) {
    return (
      await client.query(
        `insert into subscriptions (workspace_id, plan_id, status, pending_tx_ref) values ($1,$2,$3,$4) returning id`,
        [workspaceId, planId, status, ref]
      )
    ).rows[0].id as string;
  }
  function reconcile(subscriptionId: string, workspaceId: string, ref: string) {
    return client.query(
      `select reconcile_successful_payment($1,$2,$3,29,'USD','tok','tx1','{}'::jsonb,'active',now(),now()+interval '30 days',true,'subscription_activated',null,'{}'::jsonb) as id`,
      [subscriptionId, workspaceId, ref]
    );
  }

  it('is a no-op that returns the same payment id when replayed with the same tx ref', async () => {
    const ws = await workspace();
    const s = await sub(ws, 'incomplete', 'replay-ref');
    const first = await reconcile(s, ws, 'replay-ref');
    const second = await reconcile(s, ws, 'replay-ref');
    expect(second.rows[0].id).toBe(first.rows[0].id);

    const payments = await client.query(`select count(*)::int as n from payment_transactions where provider_tx_ref = 'replay-ref'`);
    expect(payments.rows[0].n).toBe(1);
    const audits = await client.query(`select count(*)::int as n from audit_log where target_id = $1`, [s]);
    expect(audits.rows[0].n).toBe(1);
  });

  it('cancels the workspace\'s old past_due row when a recovery checkout activates', async () => {
    const ws = await workspace();
    const stale = await sub(ws, 'past_due');
    const fresh = await sub(ws, 'incomplete', 'recover-ref');
    await reconcile(fresh, ws, 'recover-ref');

    const rows = await client.query(`select id, status, canceled_at from subscriptions where workspace_id = $1`, [ws]);
    const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r]));
    expect(byId[fresh].status).toBe('active');
    expect(byId[stale].status).toBe('canceled');
    expect(byId[stale].canceled_at).not.toBeNull();
  });

  it('still rejects activating a second subscription while another is active (unique index backstop)', async () => {
    const ws = await workspace();
    await sub(ws, 'active');
    const second = await sub(ws, 'incomplete', 'dup-active-ref');
    await expect(reconcile(second, ws, 'dup-active-ref')).rejects.toThrow(/uq_subscriptions_one_active_per_workspace/);
    const payments = await client.query(`select count(*)::int as n from payment_transactions where provider_tx_ref = 'dup-active-ref'`);
    expect(payments.rows[0].n).toBe(0); // whole call rolled back
  });
});
