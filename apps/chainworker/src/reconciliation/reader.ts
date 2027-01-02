import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../../../..');
const query = readFileSync(resolve(__dirname, 'positions.sql'), 'utf8').trim();
const pageSize = 500;

// Use the repository's restricted-role runner, including its privilege check,
// statement timeout and mandatory rollback. Never import the application DB.
function readPage(sql: string) {
  const result = spawnSync(
    process.execPath,
    ['.codex/skills/db-readonly-sql/scripts/query.cjs', '--limit', String(pageSize)],
    {
      cwd: root,
      input: sql,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      env: { DATABASE_READONLY_URL: process.env.DATABASE_READONLY_URL },
      timeout: 30000,
    }
  );
  if (result.status !== 0) {
    const message = result.stderr?.trim();
    if (
      message?.startsWith('Missing DATABASE_READONLY_URL') ||
      message?.startsWith('Reader lacks permission') ||
      message?.startsWith('Read-only lookup failed') ||
      message?.startsWith('Reader authentication failed') ||
      message?.startsWith('Unknown column or table') ||
      message?.startsWith('Unexpected database role')
    )
      throw new Error(message);
    throw new Error('Restricted database lookup failed. Check the reader setup and column grants.');
  }
  return JSON.parse(result.stdout) as unknown;
}

type SnapshotRow = { fingerprint: string; total: string; readAt: string };
// An audit might span multiple individually rolled-back SELECTs. Refuse to
// combine pages if *any* report field changed between those snapshots.
export function readSnapshot(fetchPage: (sql: string) => unknown = readPage) {
  const rows: unknown[] = [];
  let snapshot: SnapshotRow | undefined;
  do {
    const page = fetchPage(query + '\nLIMIT ' + pageSize + ' OFFSET ' + rows.length);
    if (!Array.isArray(page) || !page.length || page.length > pageSize)
      throw new Error('Empty or truncated database result');
    for (const row of page) {
      if (
        !row ||
        !Number.isSafeInteger(Number(row.total)) ||
        Number(row.total) < 1 ||
        !/^[a-f0-9]{32}$/.test(row.fingerprint) ||
        !Number.isFinite(Date.parse(row.readAt))
      )
        throw new Error('Missing snapshot metadata');
      snapshot ??= row;
      if (snapshot?.fingerprint !== row.fingerprint || snapshot?.total !== row.total)
        throw new Error('Database changed during pagination. Repeat the read-only audit.');
      rows.push(row);
    }
  } while (rows.length < Number(snapshot?.total));
  if (!snapshot || rows.length !== Number(snapshot.total))
    throw new Error('Incomplete database snapshot');
  return { rows, readAt: snapshot.readAt };
}
