import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

describe('auth/workspace RPCs (AW-05, AW-06, AW-07)', () => {
  let client: Client;
  beforeAll(async () => {
    client = await createFreshTestDb();
  }, 30000);
  afterAll(async () => dropTestDb(client));

  const authUser = (uid: string, email: string) => client.query(`insert into auth.users (id,email) values ($1,$2)`, [uid, email]);

  describe('provision_user_workspace', () => {
    it('creates profile, owned workspace and owner membership; second call is a no-op', async () => {
      await authUser(id(1), 'p1@x.co');
      expect((await client.query(`select provision_user_workspace($1,'p1@x.co','Ada') as ok`, [id(1)])).rows[0].ok).toBe(true);
      expect((await client.query(`select provision_user_workspace($1,'p1@x.co','Ada') as ok`, [id(1)])).rows[0].ok).toBe(false);
      const row = (
        await client.query(
          `select w.name, w.owner_user_id, m.role, m.status from users u join workspaces w on w.id = u.current_workspace_id
             join workspace_members m on m.workspace_id = w.id and m.user_id = u.id where u.id=$1`,
          [id(1)]
        )
      ).rows;
      expect(row).toEqual([{ name: "Ada's Workspace", owner_user_id: id(1), role: 'owner', status: 'active' }]);
    });

    it('under concurrency creates exactly one workspace', async () => {
      await authUser(id(2), 'p2@x.co');
      const Ctor = client.constructor as any;
      const clients: Client[] = [];
      for (let i = 0; i < 8; i++) {
        const c = new Ctor((client as any).connectionParameters);
        await c.connect();
        clients.push(c);
      }
      try {
        const res = await Promise.all(clients.map((c) => c.query(`select provision_user_workspace($1,'p2@x.co',null) as ok`, [id(2)])));
        expect(res.filter((r) => r.rows[0].ok === true)).toHaveLength(1);
      } finally {
        await Promise.all(clients.map((c) => c.end()));
      }
      expect((await client.query(`select count(*)::int c from workspace_members where user_id=$1`, [id(2)])).rows[0].c).toBe(1);
      expect((await client.query(`select count(*)::int c from workspaces where owner_user_id=$1`, [id(2)])).rows[0].c).toBe(1);
    });
  });

  describe('accept_workspace_invite', () => {
    let ws: string;
    beforeAll(async () => {
      await authUser(id(10), 'owner@x.co');
      await client.query(`select provision_user_workspace($1,'owner@x.co','O')`, [id(10)]);
      ws = (await client.query(`select current_workspace_id w from users where id=$1`, [id(10)])).rows[0].w;
      await authUser(id(11), 'invitee@x.co');
      await client.query(`select provision_user_workspace($1,'invitee@x.co','I')`, [id(11)]);
      await authUser(id(12), 'other@x.co');
      await client.query(`select provision_user_workspace($1,'other@x.co','X')`, [id(12)]);
    });
    const invite = (hash: string, email: string, expires = `now() + interval '1 day'`, role = 'member') =>
      client.query(`insert into workspace_invites (workspace_id,email,role,token_hash,expires_at,invited_by) values ($1,$2,$3,$4,${expires},$5)`, [ws, email, role, hash, id(10)]);

    it('rejects a different user\'s email and leaves the invite pending', async () => {
      await invite('t-mismatch', 'invitee@x.co');
      await expect(client.query(`select * from accept_workspace_invite('t-mismatch',$1,'other@x.co')`, [id(12)])).rejects.toThrow(/INVITE_EMAIL_MISMATCH/);
      expect((await client.query(`select status from workspace_invites where token_hash='t-mismatch'`)).rows[0].status).toBe('pending');
      expect((await client.query(`select count(*)::int c from workspace_members where workspace_id=$1 and user_id=$2`, [ws, id(12)])).rows[0].c).toBe(0);
    });

    it('accepts for the invited address (case-insensitive) with the invited role, once', async () => {
      await invite('t-ok', 'Invitee@X.co', undefined, 'admin');
      const r = (await client.query(`select * from accept_workspace_invite('t-ok',$1,'invitee@x.co')`, [id(11)])).rows[0];
      expect(r).toEqual({ workspace_id: ws, already_member: false });
      expect((await client.query(`select role,status from workspace_members where workspace_id=$1 and user_id=$2`, [ws, id(11)])).rows[0]).toEqual({ role: 'admin', status: 'active' });
      await expect(client.query(`select * from accept_workspace_invite('t-ok',$1,'invitee@x.co')`, [id(11)])).rejects.toThrow(/INVITE_INVALID/);
    });

    it('rejects expired invites', async () => {
      await invite('t-exp', 'invitee@x.co', `now() - interval '1 day'`);
      await expect(client.query(`select * from accept_workspace_invite('t-exp',$1,'invitee@x.co')`, [id(11)])).rejects.toThrow(/INVITE_INVALID/);
    });

    it('re-activates a removed member', async () => {
      await client.query(`update workspace_members set status='removed' where workspace_id=$1 and user_id=$2`, [ws, id(11)]);
      await invite('t-back', 'invitee@x.co');
      expect((await client.query(`select already_member from accept_workspace_invite('t-back',$1,'invitee@x.co')`, [id(11)])).rows[0].already_member).toBe(false);
      expect((await client.query(`select status from workspace_members where workspace_id=$1 and user_id=$2`, [ws, id(11)])).rows[0].status).toBe('active');
    });

    describe('transfer_workspace_ownership', () => {
      it('swaps roles atomically and writes the audit row', async () => {
        await client.query(`select transfer_workspace_ownership($1,$2,$3)`, [ws, id(11), id(10)]);
        expect((await client.query(`select owner_user_id from workspaces where id=$1`, [ws])).rows[0].owner_user_id).toBe(id(11));
        const roles = (await client.query(`select user_id, role from workspace_members where workspace_id=$1 and user_id in ($2,$3)`, [ws, id(10), id(11)])).rows;
        expect(Object.fromEntries(roles.map((r) => [r.user_id, r.role]))).toEqual({ [id(10)]: 'admin', [id(11)]: 'owner' });
        expect((await client.query(`select count(*)::int c from audit_log where workspace_id=$1 and action='ownership_transferred'`, [ws])).rows[0].c).toBe(1);
      });

      it('refuses a non-owner caller, a non-member target and a self-transfer, changing nothing', async () => {
        await expect(client.query(`select transfer_workspace_ownership($1,$2,$3)`, [ws, id(10), id(10)])).rejects.toThrow(/NOT_OWNER/);
        await expect(client.query(`select transfer_workspace_ownership($1,$2,$3)`, [ws, id(12), id(11)])).rejects.toThrow(/NEW_OWNER_INVALID/);
        await expect(client.query(`select transfer_workspace_ownership($1,$2,$3)`, [ws, id(11), id(11)])).rejects.toThrow(/NEW_OWNER_INVALID/);
        expect((await client.query(`select owner_user_id from workspaces where id=$1`, [ws])).rows[0].owner_user_id).toBe(id(11));
      });
    });

    it('workspace_team_progress averages each active member\'s latest period and ignores deleted users', async () => {
      const trend = (uid: string, start: string, avg: number) =>
        client.query(`insert into user_skill_trend (user_id,workspace_id,period_start,period_end,composite_avg,sessions_count) values ($1,$2,$3::date,$3::date + 7,$4,1)`, [uid, ws, start, avg]);
      await trend(id(10), '2026-01-01', 10);
      await trend(id(10), '2026-02-01', 50); // latest for user 10
      await trend(id(11), '2026-02-01', 70);
      await trend(id(12), '2026-02-01', 90);
      await client.query(`update users set deleted_at = now() where id=$1`, [id(12)]);
      const r = (await client.query(`select * from workspace_team_progress($1)`, [ws])).rows[0];
      expect(Number(r.team_average)).toBe(60);
      expect(r.member_count).toBe(2);
    });
  });
});
