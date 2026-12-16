const { existsSync, readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { parseArgs, parseEnv } = require('node:util');

const root = resolve(__dirname, '../../../..');
const { Client } = createRequire(resolve(root, 'packages/db/package.json'))('pg');
const reader = 'prediction_club_reader';
const setup = 'See .codex/skills/db-readonly-sql/references/setup.md.';

class LookupError extends Error {}

function readerConfig(env = process.env, file = resolve(root, '.env')) {
  const value =
    env.DATABASE_READONLY_URL ??
    (existsSync(file) && parseEnv(readFileSync(file, 'utf8')).DATABASE_READONLY_URL);
  if (!value) throw new LookupError('Missing DATABASE_READONLY_URL. ' + setup);

  // Pass explicit fields so connection-string options cannot override the role or TLS.
  const url = URL.parse(value);
  if (
    !url ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.username !== reader ||
    !url.hostname ||
    !url.password ||
    url.pathname.length < 2
  ) {
    throw new LookupError('Expected a complete DATABASE_READONLY_URL for prediction_club_reader.');
  }
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: reader,
    password: decodeURIComponent(url.password),
    ssl: { rejectUnauthorized: true },
    enableChannelBinding: true,
    connectionTimeoutMillis: 10_000,
  };
}

async function lookup(client, sql, limit = 50) {
  if (!/^\s*(SELECT|WITH)\b/i.test(sql)) {
    throw new LookupError('Provide one SELECT or WITH … SELECT on stdin.');
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new LookupError('--limit must be a positive integer.');
  }

  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '10s'");
    const role = await client.query(
      `SELECT 1 FROM pg_catalog.pg_roles r
       WHERE r.rolname = $1 AND current_user = r.rolname AND session_user = r.rolname
         AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
         AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = r.oid)`,
      [reader]
    );
    if (!role.rowCount) throw new LookupError('Unexpected database role or privileges. ' + setup);

    // Extended protocol parses a single statement. FETCH bounds even an unlimited query.
    await client.query({
      text: 'DECLARE lookup NO SCROLL CURSOR FOR ' + sql,
      queryMode: 'extended',
    });
    const result = await client.query('FETCH FORWARD ' + Math.min(limit, 500) + ' FROM lookup');
    return result.rows;
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  }
}

function errorMessage(error) {
  if (error instanceof LookupError) return error.message;
  // Server messages and connection errors can include SQL, data, or credentials.
  switch (error.code) {
    case '57014':
      return 'Query cancelled or timed out (10s). Narrow the lookup.';
    case '42501':
      return 'Reader lacks permission. ' + setup;
    case '42601':
    case '25006':
      return 'Invalid SQL. Provide one SELECT or WITH … SELECT.';
    case '42703':
    case '42P01':
      return 'Unknown column or table. Verify the Prisma schema and reader grants.';
    case '28P01':
      return 'Reader authentication failed. Check DATABASE_READONLY_URL.';
    default:
      return (
        'Read-only lookup failed' +
        (/^[A-Z0-9_]{1,32}$/.test(error.code) ? ' (' + error.code + ')' : '') +
        '.'
      );
  }
}

function reportError(error) {
  console.error(errorMessage(error));
  process.exitCode = 1;
}

async function main() {
  const { values } = parseArgs({ options: { limit: { type: 'string' } } });
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  const client = new Client(readerConfig());
  client.on('error', reportError);
  const sql = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
  console.log(JSON.stringify(await lookup(client, sql, limit)));
}

if (require.main === module) main().catch(reportError);

module.exports = { readerConfig, lookup, errorMessage };
