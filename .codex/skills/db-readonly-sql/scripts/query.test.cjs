const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { readerConfig, lookup, errorMessage } = require('./query.cjs');

test('requires a separate reader URL and parses .env as data', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'db-reader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, '.env');
  const owner = 'postgres://owner:example@db.invalid/club';
  const reader = 'postgres://prediction_club_reader:p%40ss@db.invalid/club';
  writeFileSync(file, 'DATABASE_URL=' + owner);
  assert.throws(() => readerConfig({ DATABASE_URL: owner }, file), /Missing DATABASE_READONLY_URL/);
  assert.throws(
    () => readerConfig({ DATABASE_READONLY_URL: owner }, file),
    /prediction_club_reader/
  );

  writeFileSync(file, 'DATABASE_READONLY_URL="' + reader + '?user=owner&sslmode=disable"');
  const config = readerConfig({}, file);
  assert.equal(config.user, 'prediction_club_reader');
  assert.equal(config.password, 'p@ss');
  assert.equal(config.ssl.rejectUnauthorized, true);
  assert.throws(() => readerConfig({ DATABASE_READONLY_URL: '' }, file), /Missing/);
});

function fakeClient({ role = true, failure } = {}) {
  const calls = [];
  return {
    calls,
    async connect() {
      calls.push('connect');
    },
    async end() {
      calls.push('end');
    },
    async query(command) {
      calls.push(command);
      if (typeof command === 'object' && failure) throw failure;
      return { rowCount: role ? 1 : 0, rows: [{ total: '3' }] };
    },
  };
}

test('counts and CTEs use a single extended statement, bounded fetch, and rollback', async () => {
  for (const [limit, expected] of [
    [undefined, 50],
    [75, 75],
    [999, 500],
  ]) {
    const client = fakeClient();
    const sql = 'WITH t AS (SELECT 1) SELECT count(*) AS total FROM t';
    assert.deepEqual(await lookup(client, sql, limit), [{ total: '3' }]);
    assert.deepEqual(client.calls.slice(1, 3), [
      'BEGIN READ ONLY',
      "SET LOCAL statement_timeout = '10s'",
    ]);
    assert.deepEqual(client.calls.slice(-4), [
      { text: 'DECLARE lookup NO SCROLL CURSOR FOR ' + sql, queryMode: 'extended' },
      'FETCH FORWARD ' + expected + ' FROM lookup',
      'ROLLBACK',
      'end',
    ]);
  }
});

test('invalid requests fail before connecting and unexpected roles never run SQL input', async () => {
  const client = fakeClient({ role: false });
  await assert.rejects(lookup(client, 'DELETE FROM t'), /SELECT/);
  await assert.rejects(lookup(client, 'SELECT 1', -1), /positive integer/);
  assert.deepEqual(client.calls, []);
  await assert.rejects(lookup(client, 'SELECT 1'), /Unexpected database role/);
  assert.equal(
    client.calls.some((call) => typeof call === 'object'),
    false
  );
  assert.deepEqual(client.calls.slice(-2), ['ROLLBACK', 'end']);
});

test('query failures roll back and never print server error details', async () => {
  const failure = Object.assign(new Error('sensitive value'), { code: '42501' });
  const client = fakeClient({ failure });
  await assert.rejects(lookup(client, 'SELECT 1'), failure);
  assert.deepEqual(client.calls.slice(-2), ['ROLLBACK', 'end']);
  assert.match(errorMessage(failure), /permission/);
  assert.doesNotMatch(errorMessage(failure), /sensitive value/);
});
