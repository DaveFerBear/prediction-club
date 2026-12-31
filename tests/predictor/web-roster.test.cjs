'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { marketSnapshot, rulesDigest } = require('@prediction-club/shared/predictions');

// Supply the web app's singleton before loading the routes. No DB, wallet or order methods.
const db = { xAccount: {}, club: {} };
globalThis.prisma = db;
const { POST } = require('../../apps/web/src/app/api/internal/predictions/route.ts');
const { searchPublicClubs } = require('../../apps/web/src/lib/public-club-search.ts');
delete globalThis.prisma;

const token = 'test-x-account-roster-'.repeat(2);
function setup(t) {
  const settings = {
    PREDICTOR_SERVICE_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
    PREDICTOR_CLUBS_JSON: '{"roster":"x-accounts"}',
    NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED: 'true',
  };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
}

function submit(body, credential = token) {
  return POST(
    new Request('https://web.example/api/internal/predictions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

test('log-only delivery reads the current club binding and rejects deleted, disabled or renamed accounts', async (t) => {
  setup(t);
  const at = (ms) => new Date(Date.now() + ms).toISOString();
  const source = { authorId: '44196397', handle: 'eLoNmUsK', postId: '111', postedAt: at(-60000) };
  const market = {
    id: '123',
    version: 'v1',
    active: true,
    closed: false,
    acceptingOrders: true,
    acceptingOrdersTimestamp: at(-3600000),
    endDate: at(3600000),
    conditionId: '0x' + 'ab'.repeat(32),
    outcomes: '["Yes","No"]',
    clobTokenIds: '["123","456"]',
    question: 'Will the device ship today?',
    description: 'Resolves Yes if it ships today.',
  };
  const body = {
    clubSlug: 'elon',
    source,
    marketId: market.id,
    outcome: 'Yes',
    matchKind: 'inferred',
    forecast: 'The device ships today.',
    rationale: 'Shipping is implied.',
    rulesDigest: rulesDigest(marketSnapshot(market, source.postedAt)),
  };
  let account = { handle: 'elonmusk', status: 'DORMANT', slug: 'elon' };
  db.xAccount.findUnique = t.mock.fn(async ({ where }) => {
    if (
      account &&
      where.authorId === source.authorId &&
      where.status.in.includes(account.status) &&
      where.club.slug === account.slug
    )
      return { handle: account.handle, clubId: 'original-club-id' };
    return null;
  });
  const logs = t.mock.method(console, 'info', () => {});
  const marketReads = t.mock.method(globalThis, 'fetch', async () => Response.json(market));
  assert.equal((await submit(body, 'unauthorized')).status, 401);
  assert.equal(db.xAccount.findUnique.mock.callCount(), 0);
  for (const status of ['DORMANT', 'ACTIVE']) {
    account.status = status;
    const result = await submit(body);
    assert.equal(result.status, 200);
    assert.equal((await result.json()).data.status, 'LOGGED');
  }
  const line = JSON.parse(logs.mock.calls[0].arguments[0]);
  assert.equal(line.sourceUrl, 'https://x.com/elonmusk/status/111');
  assert.equal((await submit({ ...body, source: { ...source, authorId: '999' } })).status, 403);
  assert.equal((await submit({ ...body, clubSlug: 'other' })).status, 403);
  account.handle = 'renamed';
  assert.equal((await submit(body)).status, 403);
  account = { handle: 'elonmusk', status: 'DISABLED', slug: 'elon' };
  assert.equal((await submit(body)).status, 403);
  account = null;
  assert.equal((await submit(body)).status, 403);
  db.xAccount.findUnique = async () => {
    throw Error('unavailable');
  };
  assert.equal((await submit(body)).status, 503);
  assert.equal(marketReads.mock.callCount(), 2);
  assert.equal(logs.mock.callCount(), 2);
});

test('public directory ranks enabled handles, active host aliases and names with literal underscores', async (t) => {
  setup(t);
  const clubs = [
    { id: 'partial', slug: 'other', name: 'Weekend Watch' },
    { id: 'hosts', slug: 'all-in', name: 'All-In' },
    { id: 'new', slug: 'club-for-new-handle', name: 'Future Club' },
    { id: 'old', slug: 'elon', name: 'A club with no enabled account' },
  ];
  const accounts = [
    { handle: 'jasonlk', authorId: '111', club: clubs[0] },
    { handle: 'Jason', authorId: '3840', club: clubs[1] },
    { handle: 'NewSacks', authorId: '1137701', club: clubs[1] },
    { handle: 'New_User', authorId: '222', club: clubs[2] },
  ];
  db.xAccount.findMany = t.mock.fn(async ({ where }) => {
    assert.deepEqual(where.status.in, ['ACTIVE', 'DORMANT']);
    assert.equal(where.club.isPublic, true);
    return accounts;
  });
  db.club.findMany = async ({ where }) => {
    assert.equal(where.isPublic, true);
    const [bySlug, byName] = where.OR;
    return clubs.filter(
      ({ slug, name }) =>
        bySlug.slug.in.includes(slug) ||
        (byName && name.toLowerCase().includes(byName.name.contains))
    );
  };
  assert.deepEqual(await searchPublicClubs('@nEW_UsEr'), ['new']);
  assert.deepEqual(db.xAccount.findMany.mock.calls[0].arguments[0].where.OR, [
    { handle: { contains: 'new\\_user', mode: 'insensitive' } },
  ]);
  assert.deepEqual(await searchPublicClubs('@Jason'), ['hosts', 'partial']);
  assert.deepEqual(await searchPublicClubs('David Sacks'), ['hosts']);
  assert.deepEqual(await searchPublicClubs('David Friedberg'), []);
  assert.deepEqual(await searchPublicClubs('All In'), ['hosts']);
  assert.deepEqual(await searchPublicClubs('weekend'), ['partial']);
  assert.deepEqual(await searchPublicClubs('@weekend'), []);
  assert.deepEqual(await searchPublicClubs('@elonmusk'), []);
  db.xAccount.findMany = async () => {
    throw Error('unavailable');
  };
  await assert.rejects(searchPublicClubs('@elonmusk'), /unavailable/);
  process.env.PREDICTOR_CLUBS_JSON = '{"roster":"fan-clubs-1000"}';
  assert.deepEqual(await searchPublicClubs('@elonmusk'), ['old']);
});
