/**
 * AUDIT FIX (AW-14): src/db/schema.sql is GENERATED from the migrations, and CI fails when it drifts.
 *
 *   npm run schema:generate   # rewrite src/db/schema.sql from the migrations
 *   npm run schema:check      # exit 1 if src/db/schema.sql is not what the migrations produce
 *
 * Needs TEST_DATABASE_URL (an admin connection to a Postgres 16 server this process may create/drop a database
 * on) and `pg_dump` (major version 16) on PATH. The migrations are applied from empty by the same harness the
 * test suite uses (test/helpers/testDb.ts), then `pg_dump --schema-only --schema=public` is normalised so the
 * output does not depend on the client's minor version.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFreshTestDb, dropTestDb, testDbConnectionString } from '../test/helpers/testDb';

const SCHEMA_PATH = join(__dirname, '..', 'src', 'db', 'schema.sql');

const HEADER = `-- =============================================================================
-- DryRun — canonical database schema (GENERATED — do not edit by hand)
-- =============================================================================
-- Produced by \`npm run schema:generate\` (backend/scripts/schema.ts): every migration in
-- backend/src/db/migrations/ is applied in order to an empty Postgres 16 database, then
--   pg_dump --schema-only --schema=public --no-owner --no-privileges
-- is run and normalised. CI runs \`npm run schema:check\` and fails if this file differs, so it cannot silently
-- drift from the migrations again. To change the schema, add a migration and regenerate.
--
-- Notes:
--  * 0011_realtime_broadcast_authorization.sql only touches Supabase's own \`realtime\` schema and is skipped
--    here (as in the test harness); it is not part of the public schema.
--  * Supabase-managed pieces (auth.users, auth.uid()) are stubbed by the harness and are not dumped.
-- =============================================================================

`;

/** Drops lines whose content depends on the pg_dump client version / session rather than on the schema. */
export function normaliseDump(raw: string): string {
  return (
    raw
      .split('\n')
      .filter((l) => !/^\\(un)?restrict\b/.test(l))
      .filter((l) => !/^-- Dumped (from database|by pg_dump) version/.test(l))
      // Depends on the encoding the throwaway database was created with (SQL_ASCII locally, UTF8 on a CI server).
      .filter((l) => !/^SET client_encoding = /.test(l))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd() + '\n'
  );
}

/** Shows what differs so a CI failure is diagnosable from its log. */
function printDiff(committed: string, generated: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'schema-diff-'));
  try {
    writeFileSync(join(dir, 'committed.sql'), committed);
    writeFileSync(join(dir, 'generated.sql'), generated);
    try {
      execFileSync('diff', ['-u', join(dir, 'committed.sql'), join(dir, 'generated.sql')], { encoding: 'utf8' });
    } catch (err) {
      const out = (err as { stdout?: string }).stdout ?? '';
      console.error(out.split('\n').slice(0, 60).join('\n'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function build(): Promise<string> {
  const client = await createFreshTestDb();
  try {
    const raw = execFileSync('pg_dump', ['--schema-only', '--schema=public', '--no-owner', '--no-privileges', testDbConnectionString()], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return HEADER + normaliseDump(raw);
  } finally {
    await dropTestDb(client);
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const generated = await build();
  if (mode === '--check') {
    const current = readFileSync(SCHEMA_PATH, 'utf8');
    if (current !== generated) {
      console.error('src/db/schema.sql is out of date with the migrations. Run `npm run schema:generate` and commit the result.');
      printDiff(current, generated);
      process.exit(1);
    }
    console.log('schema.sql matches the migrations.');
    return;
  }
  writeFileSync(SCHEMA_PATH, generated);
  console.log(`Wrote ${SCHEMA_PATH}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
