import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';

const U = '00000000-0000-0000-0000-0000000000f1';
const U2 = '00000000-0000-0000-0000-0000000000f2';

describe('JC-03 / JC-07 / JC-08 database behaviour', () => {
  let client: Client;
  let ws: string;

  beforeAll(async () => {
    client = await createFreshTestDb();
    ws = (await client.query(`insert into workspaces (name) values ('W') returning id`)).rows[0].id;
    for (const [id, e] of [[U, 'f1@x.co'], [U2, 'f2@x.co']]) {
      await client.query(`insert into auth.users (id, email) values ($1,$2)`, [id, e]);
      await client.query(`insert into users (id, email) values ($1,$2)`, [id, e]);
    }
  }, 30000);
  afterAll(async () => dropTestDb(client));

  async function scoredSession(composite: number, goal?: { type: string; achieved: boolean }) {
    const id = (
      await client.query(
        `select create_active_session($1,$2,'cold_open','[]'::jsonb,'beginner',null,'{"name":"B"}'::jsonb,'T',30,15,$3,null,null) as id`,
        [U, ws, goal?.type ?? null]
      )
    ).rows[0].id as string;
    await client.query(`update practice_sessions set status='completed', completed_at=now() where id=$1`, [id]);
    await client.query(
      `insert into session_skill_scores (session_id, clarity, value, discovery, objection_handling, brevity, cta_strength, composite_score) values ($1,1,1,1,1,1,1,$2)`,
      [id, composite]
    );
    if (goal) await client.query(`update session_goals set goal_achieved=$2 where session_id=$1`, [id, goal.achieved]);
    return id;
  }

  it('recompute_user_skill_trend keeps ONE row per day and updates it as sessions are scored (JC-03)', async () => {
    await scoredSession(60);
    await client.query(`select recompute_user_skill_trend($1,$2)`, [U, ws]);
    await scoredSession(80);
    const avg = (await client.query(`select recompute_user_skill_trend($1,$2) as a`, [U, ws])).rows[0].a;
    expect(Number(avg)).toBe(70);
    const rows = (await client.query(`select composite_avg, sessions_count from user_skill_trend where user_id=$1`, [U])).rows;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].composite_avg)).toBe(70);
    expect(rows[0].sessions_count).toBe(2);
  });

  it('prunes trend rows older than the keep window and returns null with no scores', async () => {
    await client.query(
      `insert into user_skill_trend (user_id, workspace_id, composite_avg, period_start, period_end, sessions_count) values ($1,$2,50,now()-interval '500 days',now()-interval '470 days',3)`,
      [U, ws]
    );
    await client.query(`select recompute_user_skill_trend($1,$2)`, [U, ws]);
    expect((await client.query(`select count(*)::int c from user_skill_trend where user_id=$1`, [U])).rows[0].c).toBe(1);
    expect((await client.query(`select recompute_user_skill_trend($1,$2) as a`, [U2, ws])).rows[0].a).toBeNull();
  });

  it('goal_achievement_rates aggregates in SQL', async () => {
    await scoredSession(50, { type: 'book_meeting', achieved: true });
    await scoredSession(50, { type: 'book_meeting', achieved: false });
    const rows = (await client.query(`select * from goal_achievement_rates($1,$2)`, [U, ws])).rows;
    expect(rows).toEqual([{ goal_type: 'book_meeting', total: 2, achieved: 1 }]);
  });

  it('notifications are unique per (user, dedupe_key) but unconstrained without a key', async () => {
    const ins = (key: string | null) =>
      client.query(`insert into notifications_log (user_id, channel, type, dedupe_key) values ($1,'push','t',$2)`, [U, key]);
    await ins('k');
    await expect(ins('k')).rejects.toThrow(/duplicate key/);
    await ins(null);
    await ins(null);
  });

  it('a push token belongs to one user: registering it for another moves it', async () => {
    const up = (uid: string) =>
      client.query(
        `insert into push_tokens (user_id, token) values ($1,'ExponentPushToken[x]') on conflict (token) do update set user_id = excluded.user_id`,
        [uid]
      );
    await up(U);
    await up(U2);
    const rows = (await client.query(`select user_id from push_tokens where token='ExponentPushToken[x]'`)).rows;
    expect(rows).toEqual([{ user_id: U2 }]);
  });

  it('purge functions delete in bounded batches and keep flagged evaluations longer (JC-08)', async () => {
    const sid = (await scoredSession(10)) as string;
    const ev = (age: string, flagged: boolean) =>
      client.query(
        `insert into ai_scoring_evaluations (session_id, raw_response, validation_status, reasoning, prompt_version, flagged_for_review, created_at)
         values ($1,'{}'::jsonb,'accepted','r','v1',$2, now() - $3::interval)`,
        [sid, flagged, age]
      );
    await ev('90 days', false); // purge
    await ev('90 days', true);  // keep (flagged, younger than flagged cutoff)
    await ev('200 days', true); // purge
    await ev('1 day', false);   // keep
    const n = (
      await client.query(`select purge_ai_scoring_evaluations(now() - interval '60 days', now() - interval '180 days', 1) as n`)
    ).rows[0].n;
    expect(n).toBe(1); // bounded by p_limit
    await client.query(`select purge_ai_scoring_evaluations(now() - interval '60 days', now() - interval '180 days', 100)`);
    const left = (await client.query(`select flagged_for_review f, created_at < now() - interval '60 days' old from ai_scoring_evaluations where session_id=$1 order by 1, 2`, [sid])).rows;
    expect(left).toHaveLength(2);
    expect(left.some((r) => r.f === true && r.old === true)).toBe(true);
    expect(left.some((r) => r.f === false && r.old === false)).toBe(true);

    await client.query(`insert into notifications_log (user_id, channel, type, created_at) values ($1,'push','old', now() - interval '400 days')`, [U]);
    const del = (await client.query(`select purge_notifications_log(now() - interval '180 days', 100) as n`)).rows[0].n;
    expect(del).toBe(1);
  });

  it('replace_curriculum_plan keeps exactly one active plan, even under concurrency (JC-04)', async () => {
    const { extraTestClient } = await import('../helpers/testDb');
    const run = async (weak: string) => {
      const c = await extraTestClient();
      try {
        await c.query(`select replace_curriculum_plan($1,$2,$3,'[]'::jsonb, now() + interval '7 days')`, [U, ws, weak]);
      } finally {
        await c.end();
      }
    };
    await Promise.all(['clarity', 'value', 'discovery', 'brevity', 'cta_strength'].map(run));
    const rows = (await client.query(`select status, count(*)::int n from curriculum_plans where user_id=$1 group by status`, [U])).rows;
    expect(rows.find((r) => r.status === 'active')?.n).toBe(1);
    expect(rows.find((r) => r.status === 'superseded')?.n).toBe(4);
    // the database itself refuses a second active plan
    await expect(
      client.query(`insert into curriculum_plans (user_id, workspace_id, status) values ($1,$2,'active')`, [U, ws])
    ).rejects.toThrow(/duplicate key/);
  });
});
