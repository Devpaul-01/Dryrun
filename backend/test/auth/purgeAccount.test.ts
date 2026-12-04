import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';

describe('purge_account (AW-01)', () => {
  let client: Client;
  beforeAll(async () => {
    client = await createFreshTestDb();
  }, 30000);
  afterAll(async () => dropTestDb(client));

  const user = async (id: string) => {
    await client.query(`insert into auth.users (id, email) values ($1,$2)`, [id, `${id}@x.co`]);
    await client.query(`insert into users (id, email) values ($1,$2)`, [id, `${id}@x.co`]);
  };
  const ws = async (owner: string | null) => {
    const id = (await client.query(`insert into workspaces (name, owner_user_id) values ('W',$1) returning id`, [owner])).rows[0].id;
    if (owner) await client.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1,$2,'owner','active')`, [id, owner]);
    return id as string;
  };
  const count = async (table: string, where: string, args: unknown[]) =>
    (await client.query(`select count(*)::int c from ${table} where ${where}`, args)).rows[0].c as number;

  it('purges a workspace owner in one call: owned workspace, invites authored, sessions, persona link, config edits', async () => {
    const U = '00000000-0000-0000-0000-0000000000a1';
    await user(U);
    const w = await ws(U);
    await client.query(`insert into workspace_invites (workspace_id,email,token_hash,expires_at,invited_by) values ($1,'i@x.co','th1', now()+interval '1 day',$2)`, [w, U]);
    await client.query(`insert into practice_sessions (workspace_id,user_id,scenario_type,persona_snapshot) values ($1,$2,'cold_open','{}'::jsonb)`, [w, U]);
    await client.query(`insert into personas (workspace_id,created_by_user_id,name,role,main_pain,skepticism_about,communication_style,source_type) values ($1,$2,'P','r','m','s','c','generated')`, [w, U]);
    await client.query(`update system_config set updated_by=$1 where key='payment_enforcement_enabled'`, [U]);

    await client.query(`select purge_account($1)`, [U]);

    expect(await count('users', 'id=$1', [U])).toBe(0);
    expect(await count('workspaces', 'id=$1', [w])).toBe(0);
    expect(await count('workspace_invites', 'invited_by=$1', [U])).toBe(0);
    expect(await count('practice_sessions', 'user_id=$1', [U])).toBe(0);
    expect((await client.query(`select updated_by from system_config where key='payment_enforcement_enabled'`)).rows[0].updated_by).toBeNull();
  });

  it('purges a non-owner who sent invites into someone else\'s workspace, leaving that workspace intact', async () => {
    const OWNER = '00000000-0000-0000-0000-0000000000b1';
    const MEMBER = '00000000-0000-0000-0000-0000000000b2';
    await user(OWNER);
    await user(MEMBER);
    const w = await ws(OWNER);
    await client.query(`insert into workspace_members (workspace_id,user_id,role,status) values ($1,$2,'member','active')`, [w, MEMBER]);
    await client.query(`insert into workspace_invites (workspace_id,email,token_hash,expires_at,invited_by) values ($1,'j@x.co','th2', now()+interval '1 day',$2)`, [w, MEMBER]);

    await client.query(`select purge_account($1)`, [MEMBER]);

    expect(await count('users', 'id=$1', [MEMBER])).toBe(0);
    expect(await count('workspaces', 'id=$1', [w])).toBe(1);
    expect(await count('workspace_members', 'workspace_id=$1', [w])).toBe(1);
  });

  it('refuses (PURGE_BLOCKED) and changes nothing if the user still owns a workspace with other active members', async () => {
    const OWNER = '00000000-0000-0000-0000-0000000000c1';
    const OTHER = '00000000-0000-0000-0000-0000000000c2';
    await user(OWNER);
    await user(OTHER);
    const w = await ws(OWNER);
    await client.query(`insert into workspace_members (workspace_id,user_id,role,status) values ($1,$2,'member','active')`, [w, OTHER]);

    await expect(client.query(`select purge_account($1)`, [OWNER])).rejects.toThrow(/PURGE_BLOCKED/);
    expect(await count('users', 'id=$1', [OWNER])).toBe(1);
    expect(await count('workspaces', 'id=$1', [w])).toBe(1);
  });
});
