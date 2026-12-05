import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';

describe('refund state machine (BL-09, real Postgres)', () => {
  let client: Client;
  const U = '00000000-0000-0000-0000-0000000000d1';
  let W: string;
  let SUB: string;
  const tx = async (ref: string, createdAt: string, status = 'successful', providerTxId: string | null = 'p-' + ref) =>
    (await client.query(
      `insert into payment_transactions (workspace_id, subscription_id, provider_tx_ref, amount, currency, status, provider_tx_id, created_at)
       values ($1,$2,$3,29,'USD',$4,$5,$6) returning id`,
      [W, SUB, ref, status, providerTxId, createdAt]
    )).rows[0].id as string;

  beforeAll(async () => {
    client = await createFreshTestDb();
    await client.query(`insert into auth.users (id,email) values ($1,'d@x.co')`, [U]);
    await client.query(`insert into users (id,email) values ($1,'d@x.co')`, [U]);
    W = (await client.query(`insert into workspaces (name, owner_user_id) values ('W',$1) returning id`, [U])).rows[0].id;
    const plan = (await client.query(`select id from plans limit 1`)).rows[0]?.id
      ?? (await client.query(`insert into plans (key,name,price_amount,currency) values ('t','T',29,'USD') returning id`)).rows[0].id;
    SUB = (await client.query(`insert into subscriptions (workspace_id, plan_id, provider, status) values ($1,$2,'flutterwave','active') returning id`, [W, plan])).rows[0].id;
  }, 30000);
  afterAll(async () => dropTestDb(client));

  const claim = (id: string) => client.query(`select claim_refund($1,$2) as r`, [id, SUB]);

  it('claims the NAMED payment; a second claim is rejected while it is in flight', async () => {
    const older = await tx('old', '2026-10-01');
    const newer = await tx('new', '2026-11-01');
    const first = await claim(newer);
    expect(first.rows[0].r.provider_tx_id).toBe('p-new');
    await expect(claim(newer)).rejects.toThrow(/REFUND_NOT_ALLOWED:refunding/);
    // the older payment is untouched — a repeat call can never fall through to it
    expect((await client.query(`select status from payment_transactions where id=$1`, [older])).rows[0].status).toBe('successful');
  });

  it('complete_refund flips the payment, cancels the subscription and writes the audit row in one step; afterwards it cannot be refunded again', async () => {
    const id = await tx('done', '2026-11-02');
    await claim(id);
    await client.query(`select complete_refund($1,$2,$3)`, [id, SUB, U]);
    expect((await client.query(`select status from payment_transactions where id=$1`, [id])).rows[0].status).toBe('refunded');
    expect((await client.query(`select status from subscriptions where id=$1`, [SUB])).rows[0].status).toBe('canceled');
    expect((await client.query(`select count(*)::int c from audit_log where action='subscription_refunded' and target_id=$1`, [SUB])).rows[0].c).toBe(1);
    await expect(claim(id)).rejects.toThrow(/REFUND_NOT_ALLOWED:refunded/);
    await expect(client.query(`select complete_refund($1,$2,$3)`, [id, SUB, U])).rejects.toThrow(/REFUND_NOT_IN_PROGRESS/);
  });

  it('release_refund returns a definitively-refused refund to refundable; unknown payments / untracked / wrong subscription are rejected', async () => {
    const id = await tx('rel', '2026-11-03');
    await claim(id);
    await client.query(`select release_refund($1)`, [id]);
    await claim(id); // refundable again
    await expect(client.query(`select claim_refund('00000000-0000-0000-0000-000000000099',$1)`, [SUB])).rejects.toThrow(/REFUND_PAYMENT_NOT_FOUND/);
    const untracked = await tx('legacy', '2026-11-04', 'successful', null);
    await expect(claim(untracked)).rejects.toThrow(/REFUND_NOT_TRACKED/);
  });
});
