import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb, extraTestClient } from '../helpers/testDb';

const UID = '00000000-0000-0000-0000-0000000000d1';

describe('session turn / create RPCs (PS-03, PS-04, PS-06, PS-08, PS-11)', () => {
  let client: Client;
  let ws: string;

  beforeAll(async () => {
    client = await createFreshTestDb();
    ws = (await client.query(`insert into workspaces (name) values ('W') returning id`)).rows[0].id;
    await client.query(`insert into auth.users (id, email) values ($1,'d@x.co')`, [UID]);
    await client.query(`insert into users (id, email) values ($1,'d@x.co')`, [UID]);
  }, 30000);
  afterAll(async () => dropTestDb(client));

  const create = async (retryOf: string | null = null, goal: string | null = null) =>
    (
      await client.query(
        `select create_active_session($1,$2,'cold_open','[]'::jsonb,'beginner',null,'{"name":"B"}'::jsonb,'T',30,15,$3,null,$4) as id`,
        [UID, ws, goal, retryOf]
      )
    ).rows[0].id as string;

  const turn = (sessionId: string, expectedSeq: number, userId = UID, clientId: string | null = null, evalId: string | null = null) =>
    client.query(
      `select * from record_session_turn($1,$2,$3,gen_random_uuid(),'hello',$4,'reply','mono','neutral',31,16,0,10,20,1,'v1',$5::uuid[],$6,'{"x":1}'::jsonb)`,
      [sessionId, userId, expectedSeq, clientId, [], evalId]
    );

  it('creates an active session with baseline snapshot, goal and retry link in one go', async () => {
    const original = await create();
    const id = await create(original, 'book_meeting');
    const s = (await client.query(`select status, retry_of_session_id, started_at, next_sequence_index from practice_sessions where id=$1`, [id])).rows[0];
    expect(s.status).toBe('active');
    expect(s.retry_of_session_id).toBe(original);
    expect(s.started_at).not.toBeNull();
    expect((await client.query(`select count(*)::int c from session_state_snapshots where session_id=$1`, [id])).rows[0].c).toBe(1);
    expect((await client.query(`select goal_type from session_goals where session_id=$1`, [id])).rows[0].goal_type).toBe('book_meeting');
  });

  it('persists user message, buyer reply and snapshot together with gapless sequence indexes', async () => {
    const id = await create();
    const r1 = (await turn(id, 0)).rows[0];
    expect(r1.buyer_seq).toBe(1);
    const r2 = (await turn(id, 2)).rows[0];
    expect(r2.buyer_seq).toBe(3);
    const msgs = (await client.query(`select role, sequence_index from session_messages where session_id=$1 order by sequence_index`, [id])).rows;
    expect(msgs.map((m) => `${m.role}${m.sequence_index}`)).toEqual(['user0', 'buyer1', 'user2', 'buyer3']);
    expect((await client.query(`select count(*)::int c from session_state_snapshots where session_id=$1 and sequence_index in (1,3)`, [id])).rows[0].c).toBe(2);
  });

  it('rejects a turn computed against a stale transcript (TURN_CONFLICT) without writing anything', async () => {
    const id = await create();
    await turn(id, 0);
    await expect(turn(id, 0)).rejects.toThrow(/TURN_CONFLICT/);
    expect((await client.query(`select count(*)::int c from session_messages where session_id=$1`, [id])).rows[0].c).toBe(2);
  });

  it('refuses ended sessions and other users\' sessions', async () => {
    const id = await create();
    await expect(turn(id, 0, '00000000-0000-0000-0000-0000000000ff')).rejects.toThrow(/SESSION_NOT_FOUND/);
    await client.query(`update practice_sessions set status='completed' where id=$1`, [id]);
    await expect(turn(id, 0)).rejects.toThrow(/SESSION_NOT_ACTIVE/);
  });

  it('is all-or-nothing: a failure part-way rolls back the user message and sequence allocation', async () => {
    const id = await create();
    // a duplicate client_message_id fails the *user message* insert of the second call
    await turn(id, 0, UID, 'client-1');
    await expect(turn(id, 2, UID, 'client-1')).rejects.toThrow(/session_messages_client_message_id_key/);
    const s = (await client.query(`select next_sequence_index from practice_sessions where id=$1`, [id])).rows[0];
    expect(s.next_sequence_index).toBe(2);
    expect((await client.query(`select count(*)::int c from session_messages where session_id=$1`, [id])).rows[0].c).toBe(2);
  });

  it('upsert_context_summary only ever moves forward', async () => {
    const id = await create();
    expect((await client.query(`select upsert_context_summary($1,'a',10) as ok`, [id])).rows[0].ok).toBe(true);
    expect((await client.query(`select upsert_context_summary($1,'stale',5) as ok`, [id])).rows[0].ok).toBe(false);
    expect((await client.query(`select upsert_context_summary($1,'b',20) as ok`, [id])).rows[0].ok).toBe(true);
    const row = (await client.query(`select summary_text, covers_up_to_sequence_index from session_context_summaries where session_id=$1`, [id])).rows[0];
    expect(row).toEqual({ summary_text: 'b', covers_up_to_sequence_index: 20 });
  });

  it('sessions_missing_debriefs finds completed sessions with a user message and no debrief', async () => {
    const id = await create();
    await turn(id, 0);
    await client.query(`update practice_sessions set status='completed', completed_at = now() - interval '1 hour' where id=$1`, [id]);
    const rows = (await client.query(`select * from sessions_missing_debriefs('10 minutes','24 hours',100)`)).rows;
    expect(rows.map((r) => r.id)).toContain(id);
    await client.query(`insert into session_debriefs (session_id, strength, improvement, coachable_moment) values ($1,'s','i','c')`, [id]);
    const after = (await client.query(`select * from sessions_missing_debriefs('10 minutes','24 hours',100)`)).rows;
    expect(after.map((r) => r.id)).not.toContain(id);
  });
});

describe('create_active_session monthly quota (BL-11)', () => {
  let client: Client;
  let ws: string;
  const U = '00000000-0000-0000-0000-0000000000e1';

  beforeAll(async () => {
    client = await createFreshTestDb();
    ws = (await client.query(`insert into workspaces (name) values ('Q') returning id`)).rows[0].id;
    await client.query(`insert into auth.users (id, email) values ($1,'q@x.co')`, [U]);
    await client.query(`insert into users (id, email) values ($1,'q@x.co')`, [U]);
  }, 30000);
  afterAll(async () => dropTestDb(client));

  const mk = async (limit: number | null, periodStart: string | null = null) => {
    const c = await extraTestClient();
    try {
      return (
        await c.query(
          `select create_active_session($1,$2,'cold_open','[]'::jsonb,'beginner',null,'{"name":"B"}'::jsonb,'T',30,15,null,null,null,$3,$4) as id`,
          [U, ws, limit, periodStart]
        )
      ).rows[0].id as string;
    } finally {
      await c.end();
    }
  };

  it('refuses to exceed the limit, counting active and completed but not abandoned sessions', async () => {
    const a = await mk(3);
    const b = await mk(3);
    await client.query(`update practice_sessions set status='completed' where id=$1`, [a]);
    await client.query(`update practice_sessions set status='abandoned' where id=$1`, [b]);
    await mk(3); // 1 completed + 1 new active (abandoned not counted) -> 2 counted, third allowed
    await mk(3); // 3 counted now? completed + 2 active = 3 -> next must fail
    await expect(mk(3)).rejects.toThrow(/SESSION_LIMIT_REACHED/);
  });

  it('is unlimited when no limit is given', async () => {
    await expect(mk(null)).resolves.toBeTruthy();
  });

  it('only counts sessions created inside the billing window', async () => {
    const ws3 = (await client.query(`insert into workspaces (name) values ('Q3') returning id`)).rows[0].id;
    const old = (
      await client.query(
        `select create_active_session($1,$2,'cold_open','[]'::jsonb,'beginner',null,'{"name":"B"}'::jsonb,'T',30,15,null,null,null,null,null) as id`,
        [U, ws3]
      )
    ).rows[0].id;
    await client.query(`update practice_sessions set created_at = now() - interval '40 days' where id=$1`, [old]);
    const windowStart = new Date(Date.now() - 10 * 86400_000).toISOString();
    const create = async () => {
      const c = await extraTestClient();
      try {
        return (await c.query(`select create_active_session($1,$2,'cold_open','[]'::jsonb,'beginner',null,'{"name":"B"}'::jsonb,'T',30,15,null,null,null,1,$3) as id`, [U, ws3, windowStart])).rows[0].id;
      } finally {
        await c.end();
      }
    };
    await expect(create()).resolves.toBeTruthy(); // the 40-day-old session is outside the window
    await expect(create()).rejects.toThrow(/SESSION_LIMIT_REACHED/);
  });

  it('two concurrent creates at limit-1 produce exactly one session', async () => {
    const ws2 = (await client.query(`insert into workspaces (name) values ('Q2') returning id`)).rows[0].id;
    const run = async () => {
      const c = await extraTestClient();
      try {
        await c.query(
          `select create_active_session($1,$2,'cold_open','[]'::jsonb,'beginner',null,'{"name":"B"}'::jsonb,'T',30,15,null,null,null,2,null)`,
          [U, ws2]
        );
        return 'ok';
      } catch (e) {
        return (e as Error).message;
      } finally {
        await c.end();
      }
    };
    await client.query(`select create_active_session($1,$2,'cold_open','[]'::jsonb,'beginner',null,'{"name":"B"}'::jsonb,'T',30,15,null,null,null,2,null)`, [U, ws2]);
    const results = await Promise.all([run(), run(), run(), run()]);
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => /SESSION_LIMIT_REACHED/.test(r))).toHaveLength(3);
    expect((await client.query(`select count(*)::int c from practice_sessions where workspace_id=$1`, [ws2])).rows[0].c).toBe(2);
  });
});
