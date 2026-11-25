import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';

const PERSONA = { name: 'Dana', role: 'Ops lead', main_pain: 'time', skepticism_about: 'tools', communication_style: 'terse' };

describe('demo RPCs (DM-01, DM-03)', () => {
  let client: Client;
  beforeAll(async () => {
    client = await createFreshTestDb();
  }, 30000);
  afterAll(async () => dropTestDb(client));

  async function demo(hash: string) {
    return (
      await client.query(
        `insert into demo_sessions (demo_token_hash, ip_hash, fingerprint_hash, persona_snapshot, expires_at)
         values ($1,'ip','fp',$2::jsonb, now() + interval '1 day') returning id`,
        [hash, JSON.stringify(PERSONA)]
      )
    ).rows[0].id as string;
  }

  it('claim_demo_message lets exactly `cap` of 20 parallel claims through', async () => {
    await demo('h-cap');
    const clients: Client[] = [];
    const ClientCtor = client.constructor as any;
    for (let i = 0; i < 20; i++) {
      const c = new ClientCtor((client as any).connectionParameters);
      await c.connect();
      clients.push(c);
    }
    try {
      const results = await Promise.all(clients.map((c) => c.query(`select * from claim_demo_message('h-cap', 8)`)));
      const granted = results.filter((r) => r.rowCount === 1);
      expect(granted).toHaveLength(8);
      expect(granted.map((r) => r.rows[0].user_message_count).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });

  it('release_demo_message gives a slot back and append_demo_turn appends atomically', async () => {
    const id = await demo('h-release');
    await client.query(`select * from claim_demo_message('h-release', 1)`);
    expect((await client.query(`select * from claim_demo_message('h-release', 1)`)).rowCount).toBe(0);
    await client.query(`select release_demo_message($1)`, [id]);
    expect((await client.query(`select * from claim_demo_message('h-release', 1)`)).rowCount).toBe(1);
    await client.query(`select append_demo_turn($1,'hi','hello','thinking')`, [id]);
    await client.query(`select append_demo_turn($1,'a','b',null)`, [id]);
    const msgs = (await client.query(`select messages from demo_sessions where id=$1`, [id])).rows[0].messages;
    expect(msgs.map((m: any) => m.role)).toEqual(['user', 'buyer', 'user', 'buyer']);
  });

  it('claims a conversion once, re-claims after release, and imports transactionally', async () => {
    const id = await demo('h-conv');
    await client.query(`select append_demo_turn($1,'hi','hello','m')`, [id]);

    expect((await client.query(`select * from claim_demo_conversion('h-conv')`)).rowCount).toBe(1);
    expect((await client.query(`select * from claim_demo_conversion('h-conv')`)).rowCount).toBe(0);
    await client.query(`select release_demo_conversion($1)`, [id]);
    expect((await client.query(`select * from claim_demo_conversion('h-conv')`)).rowCount).toBe(1);

    const ws = (await client.query(`insert into workspaces (name) values ('W') returning id`)).rows[0].id;
    const uid = '00000000-0000-0000-0000-0000000000c1';
    await client.query(`insert into auth.users (id, email) values ($1,'c@x.co')`, [uid]);
    await client.query(`insert into users (id, email) values ($1,'c@x.co')`, [uid]);

    const sid = (await client.query(`select import_demo_session($1,$2,$3,'7 days') as sid`, [id, uid, ws])).rows[0].sid;
    const msgs = (await client.query(`select role, sequence_index from session_messages where session_id=$1 order by sequence_index`, [sid])).rows;
    expect(msgs).toEqual([{ role: 'user', sequence_index: 0 }, { role: 'buyer', sequence_index: 1 }]);
    expect((await client.query(`select converted_to_user_id from demo_sessions where id=$1`, [id])).rows[0].converted_to_user_id).toBe(uid);

    // a second import (and any further claim) is refused
    await expect(client.query(`select import_demo_session($1,$2,$3,'7 days')`, [id, uid, ws])).rejects.toThrow(/already converted/);
    expect((await client.query(`select * from claim_demo_conversion('h-conv')`)).rowCount).toBe(0);
    // nothing leaked from the failed second import
    expect((await client.query(`select count(*)::int c from practice_sessions where workspace_id=$1`, [ws])).rows[0].c).toBe(1);
  });
});
