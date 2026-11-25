import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { createFreshTestDb, dropTestDb } from '../helpers/testDb';

/** Migration 0019: atomic playbook creation and race-free version numbering (PF-12). */
describe('playbook RPCs', () => {
  let client: Client;
  let workspaceId: string;
  const content = JSON.stringify({
    opening_message: 'o',
    discovery_questions: ['a'],
    objection_responses: [{ objection: 'x', response: 'y' }],
    closing_cta: 'c',
    key_insight: 'k',
  });

  beforeAll(async () => {
    client = await createFreshTestDb();
    workspaceId = (await client.query(`insert into workspaces (name) values ('W') returning id`)).rows[0].id;
  }, 30000);
  afterAll(async () => dropTestDb(client));

  it('creates the playbook and version 1 together and points current_version_id at it', async () => {
    const id = (
      await client.query(`select create_playbook_with_version($1,null,'T',null,null,$2::jsonb) as id`, [workspaceId, content])
    ).rows[0].id;
    const pb = (await client.query(`select current_version_id from playbooks where id=$1`, [id])).rows[0];
    const v = (await client.query(`select version_number, opening_message from playbook_versions where playbook_id=$1`, [id])).rows;
    expect(v).toEqual([{ version_number: 1, opening_message: 'o' }]);
    expect(pb.current_version_id).not.toBeNull();
  });

  it('allocates distinct, increasing version numbers under concurrent regenerations', async () => {
    const id = (
      await client.query(`select create_playbook_with_version($1,null,'T2',null,null,$2::jsonb) as id`, [workspaceId, content])
    ).rows[0].id;
    const other = new (client.constructor as any)((client as any).connectionParameters);
    await other.connect();
    try {
      await Promise.all([
        client.query(`select add_playbook_version($1,$2,$3::jsonb)`, [id, workspaceId, content]),
        other.query(`select add_playbook_version($1,$2,$3::jsonb)`, [id, workspaceId, content]),
      ]);
    } finally {
      await other.end();
    }
    const nums = (await client.query(`select version_number from playbook_versions where playbook_id=$1 order by 1`, [id])).rows.map((r) => r.version_number);
    expect(nums).toEqual([1, 2, 3]);
  });

  it('refuses to add a version to a playbook from another workspace', async () => {
    const id = (
      await client.query(`select create_playbook_with_version($1,null,'T3',null,null,$2::jsonb) as id`, [workspaceId, content])
    ).rows[0].id;
    const otherWs = (await client.query(`insert into workspaces (name) values ('Other') returning id`)).rows[0].id;
    await expect(client.query(`select add_playbook_version($1,$2,$3::jsonb)`, [id, otherWs, content])).rejects.toThrow(/not found/);
  });
});
