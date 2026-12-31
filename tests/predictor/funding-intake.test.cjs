'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const {
  MAX_SOURCE_AGE_MS,
  marketSnapshot,
  predictionId,
  rulesDigest,
  X_ACCOUNT_ROSTER,
} = require('@prediction-club/shared/predictions');

// Only author lookup and insert-once intake are available to the route.
const db = { xAccount: {}, predictionFundingRequest: {} };
globalThis.prisma = db;
const { POST } = require('../../apps/web/src/app/api/internal/predictions/route.ts');
delete globalThis.prisma;
const token = 'test-predictor-credential-'.repeat(2);

function fixture(t) {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const at = (offset) => new Date(now + offset).toISOString();
  const env = {
    PREDICTOR_SERVICE_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
    PREDICTOR_CLUBS_JSON: X_ACCOUNT_ROSTER,
    PREDICTOR_FUNDING_QUEUE_ENABLED: 'true',
    NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED: 'true',
  };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const author = { handle: 'author', clubId: 'original-id' };
  const source = { authorId: '123', postId: '456', handle: author.handle, postedAt: at(-60000) };
  const market = {
    id: '789',
    version: 'v1',
    active: true,
    closed: false,
    acceptingOrders: true,
    acceptingOrdersTimestamp: at(-2 * MAX_SOURCE_AGE_MS),
    endDate: at(3600000),
    conditionId: '0x' + 'ab'.repeat(32),
    outcomes: '["Yes","No"]',
    clobTokenIds: '["123","456"]',
    question: 'Will the device ship today?',
    description: 'Resolves Yes if it ships today.',
  };
  const body = {
    clubSlug: 'example',
    source,
    marketId: market.id,
    outcome: 'Yes',
    matchKind: 'direct',
    forecast: 'The device ships today.',
    rationale: 'Shipping deadline matches.',
    rulesDigest: rulesDigest(marketSnapshot(market, source.postedAt)),
  };
  const logs = t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://gamma-api.polymarket.com/markets/' + market.id);
    return Response.json(market);
  });
  db.xAccount.findUnique = async ({ select }) => {
    assert.equal(select.clubId, true);
    return author;
  };
  const rows = new Map();
  db.predictionFundingRequest.createMany = t.mock.fn(async ({ data, skipDuplicates }) => {
    assert.equal(skipDuplicates, true);
    assert.equal(data.length, 1);
    const [row] = data;
    if (rows.has(row.id)) return { count: 0 };
    rows.set(row.id, structuredClone(row));
    return { count: 1 };
  });
  db.predictionFundingRequest.findUniqueOrThrow = async ({ where }) => rows.get(where.id);
  const submit = (patch = {}) =>
    POST(
      new Request('https://web.example/api/internal/predictions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, ...patch }),
      })
    );
  return { author, market, body, submit, rows, logs, at };
}

test('funding intake requires explicit opt-in and the database roster even with orders enabled', async (t) => {
  const { body, submit, rows } = fixture(t);
  delete process.env.PREDICTOR_FUNDING_QUEUE_ENABLED;
  assert.equal((await submit()).status, 200);
  process.env.PREDICTOR_FUNDING_QUEUE_ENABLED = 'TRUE';
  assert.equal((await submit()).status, 200);
  process.env.PREDICTOR_FUNDING_QUEUE_ENABLED = 'true';
  const { authorId, handle } = body.source;
  process.env.PREDICTOR_CLUBS_JSON = JSON.stringify([
    { clubSlug: body.clubSlug, accounts: [{ authorId, handle }] },
  ]);
  assert.equal((await submit()).status, 200);
  assert.equal(rows.size, 0);
});

test('only validated submissions reach intake, with no request-supplied funding controls', async (t) => {
  const { body, submit, rows, market, author, at } = fixture(t);
  for (const key of ['clubId', 'amount', 'safeAddress', 'expiresAt', 'enabled']) {
    assert.equal((await submit({ [key]: 'override' })).status, 400);
  }
  assert.equal((await submit({ outcome: 'unknown' })).status, 422);
  assert.equal((await submit({ rulesDigest: '0'.repeat(64) })).status, 409);
  const expired = { ...body.source, postedAt: at(-MAX_SOURCE_AGE_MS) };
  assert.equal((await submit({ source: expired })).status, 422);
  market.closed = true;
  assert.equal((await submit()).status, 422);
  market.closed = false;
  author.clubId = null;
  assert.equal((await submit()).status, 403);
  assert.equal(rows.size, 0);
});

test('concurrent retries preserve one immutable request and its original market deadline', async (t) => {
  const { body, submit, rows, market, author } = fixture(t);
  const id = predictionId(body);
  for (const response of await Promise.all([submit(), submit()])) {
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { predictionId: id, status: 'LOGGED' });
  }
  assert.equal((await submit({ outcome: 'No' })).status, 409);
  author.clubId = 'replacement-club';
  assert.equal((await submit()).status, 409);
  assert.equal(rows.size, 1);
  assert.deepEqual(rows.get(id), {
    id,
    clubId: 'original-id',
    payload: body,
    expiresAt: new Date(market.endDate),
  });
});

test('a queue outage is retryable without logging success, and source age caps a later market end', async (t) => {
  const { body, submit, rows, market, logs, at } = fixture(t);
  market.endDate = at(2 * MAX_SOURCE_AGE_MS);
  body.rulesDigest = rulesDigest(marketSnapshot(market, body.source.postedAt));
  db.predictionFundingRequest.createMany.mock.mockImplementationOnce(async () => {
    throw new Error('sensitive details');
  });
  const response = await submit();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'PREDICTOR_UNAVAILABLE');
  assert.equal(logs.mock.callCount(), 0);
  assert.equal((await submit()).status, 200);
  assert.equal(rows.get(predictionId(body)).expiresAt.toISOString(), at(MAX_SOURCE_AGE_MS - 60000));
});
