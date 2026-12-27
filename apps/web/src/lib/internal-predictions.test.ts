import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import {
  marketSnapshot,
  MAX_SOURCE_AGE_MS,
  rulesDigest,
  type PredictionSubmission,
} from '@prediction-club/shared/predictions';
import { POST } from '../app/api/internal/predictions/route';

const token = 'test-predictor-credential-'.repeat(2);
const tokenHash = createHash('sha256').update(token).digest('hex');
const club = {
  clubSlug: 'example-tech',
  accounts: [{ authorId: '12345678', handle: 'exampleauthor' }],
  matching: 'standard',
};
const now = Date.now();
const at = (offset: number) => new Date(now + offset).toISOString();
const source = { ...club.accounts[0], postId: '1234567890123456789', postedAt: at(-60_000) };
const market = {
  id: '987654',
  version: 'v1',
  active: true,
  closed: false,
  archived: false,
  acceptingOrders: true,
  acceptingOrdersTimestamp: at(-3_600_000),
  startDate: at(-3_600_000),
  endDate: at(3_600_000),
  question: 'Will the device ship today?',
  description: 'Resolves Yes if the device ships today.',
  conditionId: '0x' + 'ab'.repeat(32),
  outcomes: '["Yes","No"]',
  clobTokenIds: '["123","456"]',
};
const snapshot = marketSnapshot(market, source.postedAt, now);
assert.ok(snapshot);
const prediction: PredictionSubmission = {
  clubSlug: club.clubSlug,
  source,
  marketId: market.id,
  outcome: 'Yes',
  matchKind: 'direct',
  forecast: 'The device will ship today.',
  rationale: 'The post states the deadline.',
  rulesDigest: rulesDigest(snapshot),
};

function fixture(t: TestContext) {
  const env = {
    PREDICTOR_SERVICE_TOKEN_SHA256: tokenHash,
    PREDICTOR_CLUBS_JSON: JSON.stringify([club]),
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
  t.mock.method(Date, 'now', () => now);
  const logs: string[] = [];
  t.mock.method(console, 'info', (message: string) => logs.push(message));
  const gamma = { response: () => Response.json(market) };
  const reads = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://gamma-api.polymarket.com/markets/' + market.id);
    assert.equal(init.method ?? 'GET', 'GET');
    assert.equal(new Headers(init.headers).has('Authorization'), false);
    return gamma.response();
  });
  return { logs, gamma, reads };
}

function post(body: unknown = prediction, headers: Record<string, string> = {}) {
  return POST(
    new Request('https://web.example/api/internal/predictions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
}

async function rejects(response: Promise<Response>, status: number, code: string) {
  const result = await response;
  assert.equal(result.status, status);
  const body = await result.json();
  assert.equal(body.success, false);
  assert.equal(body.error.code, code);
  assert.ok(!JSON.stringify(body).includes(token));
}

test('only a configured service credential authorizes the endpoint', async (t) => {
  const { reads, logs } = fixture(t);
  for (const Authorization of [
    '',
    'Basic ' + token,
    'Bearer ' + tokenHash,
    'Bearer ' + token + 'x',
    'Bearer ' + 'x'.repeat(token.length),
  ]) {
    await rejects(
      post(prediction, { Authorization, Cookie: 'pc_session=ignored' }),
      401,
      'UNAUTHORIZED'
    );
  }
  delete process.env.PREDICTOR_SERVICE_TOKEN_SHA256;
  await rejects(post(), 503, 'PREDICTOR_UNAVAILABLE');
  for (const invalid of ['short', 'z'.repeat(64), tokenHash + '00']) {
    process.env.PREDICTOR_SERVICE_TOKEN_SHA256 = invalid;
    await rejects(post(), 503, 'PREDICTOR_UNAVAILABLE');
  }
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(logs, []);
});

test('rejects malformed, oversized and untrusted fields before any external read', async (t) => {
  const { reads, logs } = fixture(t);
  for (const body of [
    '{',
    JSON.stringify(prediction) + ' '.repeat(16 * 1024),
    { ...prediction, source: { ...source, postId: 123 } },
    { ...prediction, source: { ...source, url: 'https://example.org' } },
    { ...prediction, marketId: '../markets' },
    { ...prediction, matchKind: 'reject' },
    ...[
      'adminUserId',
      'commitAmount',
      'targetTokenId',
      'wallet',
      'members',
      'predictionId',
      'status',
    ].map((key) => ({
      ...prediction,
      [key]: 'override',
    })),
  ]) {
    await rejects(post(body), 400, 'VALIDATION_ERROR');
  }
  await rejects(post(prediction, { 'Content-Type': 'text/plain' }), 400, 'VALIDATION_ERROR');
  await rejects(post(prediction, { 'Content-Length': '1000000' }), 400, 'VALIDATION_ERROR');
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(logs, []);
});

test('checks club, account, matching policy and post time before fetching a market', async (t) => {
  const { reads, logs } = fixture(t);
  for (const patch of [
    { clubSlug: 'unknown-club' },
    { source: { ...source, authorId: '888888' } },
    { source: { ...source, handle: 'another' } },
  ]) {
    await rejects(post({ ...prediction, ...patch }), 403, 'FORBIDDEN');
  }
  for (const postedAt of [at(-MAX_SOURCE_AGE_MS - 1), at(60_001)]) {
    await rejects(post({ ...prediction, source: { ...source, postedAt } }), 422, 'STALE_SOURCE');
  }
  process.env.PREDICTOR_CLUBS_JSON = JSON.stringify([{ ...club, matching: 'strict' }]);
  await rejects(post({ ...prediction, matchKind: 'inferred' }), 422, 'MATCH_POLICY');
  delete process.env.PREDICTOR_CLUBS_JSON;
  await rejects(post(), 403, 'FORBIDDEN');
  process.env.PREDICTOR_CLUBS_JSON = '{';
  await rejects(post(), 503, 'PREDICTOR_UNAVAILABLE');
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(logs, []);
});

test('revalidates identity, open trading windows, side and exact market rules', async (t) => {
  const { gamma, logs } = fixture(t);
  await rejects(post({ ...prediction, outcome: 'yes' }), 422, 'INVALID_OUTCOME');
  for (const patch of [
    { id: '100' },
    { closed: true },
    { acceptingOrders: false },
    { acceptingOrdersTimestamp: at(-30_000) },
    { endDate: at(-10_000) },
  ]) {
    gamma.response = () => Response.json({ ...market, ...patch });
    await rejects(post(), 422, 'INELIGIBLE_MARKET');
  }
  gamma.response = () => Response.json({ ...market, description: 'Different terms' });
  await rejects(post(), 409, 'RULES_CHANGED');
  gamma.response = () => new Response(token, { status: 404 });
  await rejects(post(), 422, 'INELIGIBLE_MARKET');
  gamma.response = () => new Response(token, { status: 503 });
  await rejects(post(), 503, 'MARKET_UNAVAILABLE');
  assert.deepEqual(logs, []);
});

test('logs only, including replays and when the web order flag is enabled', async (t) => {
  const { logs, reads } = fixture(t);
  const id = `predictor:${club.clubSlug}:${source.postId}:${market.id}`;
  for (const matchKind of ['direct', 'inferred']) {
    const response = await post({ ...prediction, matchKind });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      success: true,
      data: { predictionId: id, status: 'LOGGED' },
    });
    const line = logs.at(-1)!;
    assert.ok(!line.includes(token));
    const entry = JSON.parse(line);
    assert.equal(entry.event, 'predictor.prediction');
    assert.equal(entry.status, 'LOGGED');
    assert.equal(entry.predictionId, id);
    assert.equal(entry.matchKind, matchKind);
    assert.equal(
      entry.sourceUrl,
      `https://x.com/${club.accounts[0].handle}/status/${source.postId}`
    );
    assert.equal(entry.outcome, prediction.outcome);
    assert.equal(entry.marketQuestion, market.question);
  }
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(logs.length, 2);
});
