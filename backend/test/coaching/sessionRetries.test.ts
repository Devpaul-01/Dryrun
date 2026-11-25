import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';

/** Migration 0020 (JC-01): the exact upsert scoring.service.ts issues must work. */
describe('session_retries upsert', () => {
  let client: Client;
  let original: string;
  let retry: string;

  beforeAll(async () => {
    client = await createFreshTestDb();
    const ws = (await client.query(`insert into workspaces (name) values ('W') returning id`)).rows[0].id;
    await client.query(`insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000000a','a@x.co')`);
    await client.query(`insert into users (id, email) values ('00000000-0000-0000-0000-00000000000a','a@x.co')`);
    const mk = async () =>
      (
        await client.query(
          `insert into practice_sessions (workspace_id, user_id, scenario_type, persona_snapshot)
           values ($1,'00000000-0000-0000-0000-00000000000a','cold_open','{}'::jsonb) returning id`,
          [ws]
        )
      ).rows[0].id as string;
    original = await mk();
    retry = await mk();
  }, 30000);
  afterAll(async () => dropTestDb(client));

  const upsert = (comparison: object) =>
    client.query(
      `insert into session_retries (original_session_id, retry_session_id, comparison)
       values ($1,$2,$3::jsonb)
       on conflict (retry_session_id) do update set comparison = excluded.comparison`,
      [original, retry, JSON.stringify(comparison)]
    );

  it('inserts, then updates in place on a second write', async () => {
    await upsert({ v: 1 });
    await upsert({ v: 2 });
    const rows = (await client.query(`select comparison from session_retries where retry_session_id=$1`, [retry])).rows;
    expect(rows).toEqual([{ comparison: { v: 2 } }]);
  });
});
