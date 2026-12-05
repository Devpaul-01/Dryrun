import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';

describe('create_persona_from_source (PF-05, PF-07, real Postgres)', () => {
  let client: Client;
  const U1 = '00000000-0000-0000-0000-0000000000c1';
  const U2 = '00000000-0000-0000-0000-0000000000c2';
  let W1: string;
  let W2: string;

  beforeAll(async () => {
    client = await createFreshTestDb();
    for (const u of [U1, U2]) {
      await client.query(`insert into auth.users (id,email) values ($1,$2)`, [u, `${u}@x.co`]);
      await client.query(`insert into users (id,email) values ($1,$2)`, [u, `${u}@x.co`]);
    }
    W1 = (await client.query(`insert into workspaces (name, owner_user_id) values ('W1',$1) returning id`, [U1])).rows[0].id;
    W2 = (await client.query(`insert into workspaces (name, owner_user_id) values ('W2',$1) returning id`, [U2])).rows[0].id;
  }, 30000);
  afterAll(async () => dropTestDb(client));

  const upload = async (ws: string, user: string, over: Record<string, string> = {}) =>
    (await client.query(
      `insert into uploads (workspace_id,user_id,purpose,storage_path,original_filename,mime_type,size_bytes,av_scan_status,status)
       values ($1,$2,$3,$4,'f.pdf','application/pdf',10,$5,$6) returning id`,
      [ws, user, over.purpose ?? 'persona_source', `p/${Math.random()}`, over.av ?? 'pending', over.status ?? 'processing']
    )).rows[0].id as string;
  const call = (ws: string, user: string, kind: string, over: { text?: string; url?: string; upload?: string } = {}) =>
    client.query(`select create_persona_from_source($1,$2,'cold_open',$3::persona_source_kind,$4,$5,$6) as r`, [
      ws, user, kind, over.text ?? null, over.url ?? null, over.upload ?? null,
    ]);

  it("refuses an upload from another workspace, another user, or another purpose (PF-05)", async () => {
    const foreignWs = await upload(W2, U2);
    await expect(call(W1, U1, 'upload', { upload: foreignWs })).rejects.toThrow(/UPLOAD_NOT_FOUND/);
    const sameWsOtherUser = await upload(W1, U2);
    await expect(call(W1, U1, 'upload', { upload: sameWsOtherUser })).rejects.toThrow(/UPLOAD_NOT_FOUND/);
    const wrongPurpose = await upload(W1, U1, { purpose: 'session_context' });
    await expect(call(W1, U1, 'upload', { upload: wrongPurpose })).rejects.toThrow(/UPLOAD_NOT_FOUND/);
    expect((await client.query(`select count(*)::int c from personas where workspace_id=$1`, [W1])).rows[0].c).toBe(0);
  });

  it('refuses a rejected or scan-error upload', async () => {
    for (const av of ['flagged', 'scan_error']) {
      const id = await upload(W1, U1, { av });
      await expect(call(W1, U1, 'upload', { upload: id })).rejects.toThrow(/UPLOAD_REJECTED/);
    }
  });

  it('creates persona + source together and is idempotent per upload', async () => {
    const id = await upload(W1, U1);
    const first = (await call(W1, U1, 'upload', { upload: id })).rows[0].r;
    expect(first.created).toBe(true);
    const second = (await call(W1, U1, 'upload', { upload: id })).rows[0].r;
    expect(second).toMatchObject({ created: false, persona_id: first.persona_id, source_id: first.source_id });
    const persona = (await client.query(`select generation_status, source_type from personas where id=$1`, [first.persona_id])).rows[0];
    expect(persona).toEqual({ generation_status: 'generating', source_type: 'document' });
    expect((await client.query(`select count(*)::int c from persona_sources where raw_reference=$1`, [id])).rows[0].c).toBe(1);
  });

  it('pasted text starts as an extracted source; empty input is rejected without leaving a persona behind', async () => {
    const ok = (await call(W1, U1, 'pasted_text', { text: 'hello' })).rows[0].r;
    expect((await client.query(`select status from persona_sources where id=$1`, [ok.source_id])).rows[0].status).toBe('extracted');
    const before = (await client.query(`select count(*)::int c from personas`)).rows[0].c;
    await expect(call(W1, U1, 'pasted_text', { text: '  ' })).rejects.toThrow(/TEXT_REQUIRED/);
    expect((await client.query(`select count(*)::int c from personas`)).rows[0].c).toBe(before);
  });
});
