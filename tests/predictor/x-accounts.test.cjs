'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const {
  X_ACCOUNT_ROSTER,
  FAN_ROSTER,
  rankAccounts,
  snapshotAt,
  parseXAccountRoster,
} = require('@prediction-club/shared/predictions');
const { initialAccounts, seedXAccounts } = require('../../packages/db/scripts/x-account-seed.ts');
const { config } = require('../../apps/predictor/src/config.ts');
const { emptyState } = require('../../apps/predictor/src/state.ts');
const { runtime } = require('../../apps/predictor/src/runtime.ts');
const { startRoster } = require('../../apps/predictor/src/roster.ts');

const db = { xAccount: {} };
globalThis.prisma = db;
const { GET, PATCH } = require('../../apps/web/src/app/api/internal/x-accounts/route.ts');
delete globalThis.prisma;
const day = 86400000;
const token = 'fixture-x-account-service-'.repeat(2);
const origin = 'https://club.example';
const iso = (n) => new Date(n).toISOString();
function setup(t) {
  const env = {
    PREDICTOR_SERVICE_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
    PREDICTOR_CLUBS_JSON: X_ACCOUNT_ROSTER,
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    process.env[key] = value;
  }
  return config({
    ...env,
    PREDICTOR_WEB_ORIGIN: origin,
    PREDICTOR_SERVICE_TOKEN: token,
    TEAPAW_API_KEY: 'tpk_' + 'a'.repeat(64),
    OPENAI_API_KEY: 'unused',
  });
}

test('seed covers every author and uses the expected initial schedule', async () => {
  const rows = initialAccounts();
  assert.equal(rows.length, 1000);
  assert.equal(new Set(rows.map((r) => r.handle.toLowerCase())).size, 1000);
  assert.equal(new Set(rows.filter((r) => r.clubSlug).map((r) => r.clubSlug)).size, 986);
  assert.equal(rows.filter((r) => r.clubSlug === 'all-in').length, 4);
  assert.equal(rows.filter((r) => !r.authorId).length, 10);
  assert.equal(
    rows.filter((r) => r.holdReason && r.status === 'DISABLED' && !r.pollMinutes).length,
    11
  );
  assert.equal(rows.filter((r) => r.lastPredictionAt).length, 7);
  assert.equal(
    rows.reduce((s, x) => s + (x.pollMinutes ? 1440 / x.pollMinutes : 0), 0),
    7259
  );
  const fast = rows
    .filter((a) => a.pollMinutes === 20)
    .map((a) => a.handle)
    .sort();
  assert.deepEqual(
    fast,
    [
      'kimmonismus',
      'unicodeveloper',
      'saylor',
      'brivael',
      'teortaxestex',
      'bindureddy',
      'danielnewmanUV',
      'GaryMarcus',
      'andrewcurran_',
      'Scobleizer',
    ].sort()
  );
  assert.equal(rows.find((a) => a.handle === 'teortaxestex').predictionVelocity, 3);
  assert.equal(rows.find((a) => a.handle === 'elonmusk').pollMinutes, 40);
  const stored = new Map();
  const api = {
    $transaction: async (fn) =>
      fn({
        club: {
          findMany: async ({ where }) => {
            assert.equal(where.isPublic, true);
            assert.equal(where.members.some.user.email, 'predictionclubagent@gmail.com');
            return where.slug.in.map((slug) => ({ id: 'club-' + slug, slug }));
          },
        },
        xAccount: {
          createMany: async ({ data, skipDuplicates }) => {
            assert.equal(skipDuplicates, true);
            const n = stored.size;
            for (const row of data) if (!stored.has(row.handle)) stored.set(row.handle, row);
            return { count: stored.size - n };
          },
          findMany: async () => [...stored.values()],
        },
      }),
  };
  assert.deepEqual(await seedXAccounts(api), { inserted: 1000, verified: 1000, clubs: 986 });
  stored.get('elonmusk').pollOverrideMinutes = 20;
  assert.equal((await seedXAccounts(api)).inserted, 0);
  assert.equal(stored.get('elonmusk').pollOverrideMinutes, 20);
  stored.get('Jason').clubId = 'wrong';
  await assert.rejects(() => seedXAccounts(api), /conflict/);
});

test('only accepted activity survives after the prior fades. Caps, overrides, reactivation and holds are independent', () => {
  const rows = initialAccounts();
  const today = snapshotAt + 90 * day;
  const empty = { asOf: iso(today), startedAt: iso(snapshotAt), stats: [], reactivated: [] };
  const old = rankAccounts(rows, empty);
  assert(old.every((r) => r.predictionVelocity === 0));
  const active = rows.filter((r) => r.status === 'ACTIVE');
  const dormant = rows.find((r) => r.status === 'DORMANT');
  const blocked = rows.find((r) => r.status === 'DISABLED' && r.authorId);
  active[0].pollOverrideMinutes = 20;
  active[1].pollOverrideMinutes = 1440;
  const stats = active
    .slice(1, 150)
    .map((r, i) => ({ authorId: r.authorId, count: i + 1, lastPredictionAt: iso(today - 100) }));
  const result = rankAccounts(rows, {
    ...empty,
    stats,
    reactivated: [dormant.authorId, blocked.authorId],
  });
  assert.equal(result.length, 989);
  assert.equal(result.filter((r) => r.pollMinutes === 20).length, 9);
  assert.equal(result.filter((r) => r.pollMinutes === 40).length, 48);
  assert.equal(result[0].authorId, active[149].authorId);
  assert.equal(result.find((r) => r.authorId === dormant.authorId).reactivate, true);
  assert(!result.some((r) => r.authorId === blocked.authorId));
  const cold = rankAccounts(rows, { ...empty, startedAt: iso(today - day) });
  assert(cold.some((r) => r.predictionVelocity > 5));
});

test('roster endpoints authenticate, reject malformed or stale reports, and never accept a requested interval', async (t) => {
  setup(t);
  const endpoint = origin + '/api/internal/x-accounts';
  const report = {
    asOf: iso(Date.now()),
    startedAt: iso(Date.now() - day),
    stats: [],
    reactivated: [],
  };
  const req = (body, secret = token) =>
    new Request(endpoint, {
      method: body ? 'PATCH' : 'GET',
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  assert.equal((await GET(req(null, 'bad'))).status, 401);
  assert.equal((await PATCH(req(report, 'bad'))).status, 401);
  const stat = { authorId: '10', count: 1, lastPredictionAt: report.asOf };
  for (const body of [
    { ...report, stats: [stat, stat] },
    { ...report, stats: [{ ...stat, count: -1 }] },
    { ...report, asOf: iso(Date.now() - 600_000) },
    { ...report, pollMinutes: 20 },
    { ...report, stats: [{ ...stat, clubId: 'fake' }] },
    { ...report, reactivated: ['10', '10'] },
    { ...report, stats: [{ ...stat, lastPredictionAt: iso(Date.now() - 31 * day) }] },
  ])
    assert.equal((await PATCH(req(body))).status, 400);
  process.env.PREDICTOR_CLUBS_JSON = FAN_ROSTER;
  assert.equal((await GET(req())).status, 503);
  assert.equal((await PATCH(req(report))).status, 503);
  process.env.PREDICTOR_CLUBS_JSON = X_ACCOUNT_ROSTER;
  db.xAccount.findMany = async () => [];
  assert.equal((await GET(req())).status, 503);
  assert.throws(() => parseXAccountRoster({ total: 1000, held: 11, accounts: [] }));
});

test('database roster loads once, refreshes atomically and retries daily reports without losing the worker checkpoint', async (t) => {
  let now = snapshotAt + 5000;
  t.mock.method(Date, 'now', () => now);
  const settings = setup(t);
  const signal = new AbortController().signal;
  const store = { state: emptyState(), save() {} };
  const events = [];
  const log = (event, fields) => events.push([event, fields]);
  const accounts = initialAccounts().map((r) => ({
    ...r,
    club: r.clubSlug ? { slug: r.clubSlug } : null,
  }));
  db.xAccount.findMany = async () => accounts;
  let broken = true,
    writeError = true;
  let patches = 0;
  db.$transaction = async (fn) =>
    fn({
      xAccount: db.xAccount,
      $executeRaw: async (_query, _asOf, values) => {
        if (writeError) throw Error('db offline');
        const schedule = JSON.parse(values);
        assert.equal(schedule.length, 989);
        for (const entry of schedule) {
          const row = accounts.find((a) => a.authorId === entry.authorId);
          row.pollMinutes = entry.pollMinutes;
          if (entry.reactivate) row.status = 'ACTIVE';
        }
        return schedule.length;
      },
    });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.href, origin + '/api/internal/x-accounts');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token);
    if (init.method === 'PATCH') {
      patches++;
      assert.equal(JSON.parse(init.body).stats.length, 8);
      return PATCH(new Request(url, init));
    }
    if (broken)
      return Response.json({ success: true, data: { total: 1000, held: 11, accounts: [] } });
    return GET(new Request(url, init));
  });
  await assert.rejects(() => startRoster(settings, store, signal, log));
  assert.equal(store.state.priority, undefined);
  broken = false;
  const step = await startRoster(settings, store, signal, log);
  const worker = runtime(settings, signal, log);
  assert.equal(worker.intervals.size, 989);
  assert.equal(worker.clubs.length, 986);
  assert.equal(worker.clubs.find((c) => c.clubSlug === 'all-in').accounts.length, 4);
  assert.equal(worker.intervals.get('44196397'), 40);
  const quiet = accounts.find((r) => r.status === 'DORMANT');
  store.state.accounts[quiet.authorId] = { activated: now, through: now, reactivated: true };
  for (let i = 0; i < 20; i++)
    store.state.priority.matches.push({
      authorId: '44196397',
      postedAt: now,
      marketId: String(1000 + i),
    });
  broken = true;
  now += 3600000;
  await step();
  assert.equal(events.at(-1)[0], 'roster_refresh_failed');
  assert.equal(worker.intervals.size, 989);
  broken = false;
  const pinned = accounts.find((a) => a.handle === 'Jason');
  pinned.pollOverrideMinutes = 240;
  now += day;
  store.state.jsonPauseUntil = now + 100;
  await step();
  assert.equal(patches, 0);
  assert(worker.pollOverrides.has(pinned.authorId));
  now += 300_000;
  await step();
  assert.equal(patches, 1);
  assert.equal(events.at(-1)[0], 'priority_update_failed');
  writeError = false;
  now += 300_000;
  await step();
  assert.equal(patches, 2);
  assert.equal(worker.intervals.get('44196397'), 20);
  assert.equal(worker.intervals.get(quiet.authorId), 240);
  assert.equal(worker.intervals.get(pinned.authorId), 240);
  const before = structuredClone(store.state.priority);
  const restart = await startRoster(settings, store, signal, log);
  await restart();
  assert.deepEqual(store.state.priority, before);
  assert.equal(patches, 2);
  assert(!JSON.stringify([events, store.state]).includes(token));
});
