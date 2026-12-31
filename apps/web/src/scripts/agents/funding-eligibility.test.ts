import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  marketSnapshot,
  MAX_SOURCE_AGE_MS,
  predictionId,
  rulesDigest,
  type PredictionSubmission,
} from '@prediction-club/shared/predictions';
import { assertFundingEligibility } from './funding-eligibility';

const now = Date.parse('2026-12-30T09:00:00Z');
const posted = now - 10 * 60_000;
const source = {
  postId: String((BigInt(posted) - 1288834974657n) << 22n),
  authorId: '42',
  handle: 'Example',
  postedAt: new Date(posted).toISOString(),
};
const conditionId = '0x' + 'ab'.repeat(32);
const market = {
  conditionId,
  id: '17',
  version: 'v1',
  active: true,
  acceptingOrders: true,
  closed: false,
  startDate: new Date(posted - 1000).toISOString(),
  endDate: new Date(now + 3_600_000).toISOString(),
  description: 'Resolves Yes if it ships by the deadline.',
  question: 'Will it ship today?',
  outcomes: ['Yes', 'No'],
  clobTokenIds: '["21","22"]',
};
const snapshot = marketSnapshot(market, source.postedAt, now);
assert.ok(snapshot);
const payload: PredictionSubmission = {
  source,
  clubSlug: 'example',
  marketId: market.id,
  outcome: 'No',
  rulesDigest: rulesDigest(snapshot),
  matchKind: 'direct',
  forecast: 'It will not ship today.',
  rationale: 'The forecast matches the deadline.',
};
const request = {
  id: predictionId(payload),
  clubId: 'original',
  createdAt: new Date(now - 5000),
  expiresAt: new Date(market.endDate),
  payload,
};

function fixture(t: TestContext) {
  for (const [key, value] of Object.entries({
    NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED: 'true',
    POLYMARKET_BUILDER_CODE: '',
  })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const data = {
    author: 'example',
    overlap: false,
    gamma: { ...market },
    fee: 0.05,
    liquidity: 2,
    bookToken: '22',
    timeAfterQuote: now,
  };
  const tx = {
    xAccount: {
      async findUnique({ where }: { where: unknown }) {
        assert.deepEqual(where, {
          authorId: source.authorId,
          clubId: request.clubId,
          club: { slug: payload.clubSlug },
          status: { in: ['ACTIVE', 'DORMANT'] },
        });
        return data.author ? { handle: data.author } : null;
      },
    },
    predictionRound: {
      async findFirst({ where }: { where: unknown }) {
        assert.deepEqual(where, {
          clubId: request.clubId,
          conditionId: { equals: conditionId, mode: 'insensitive' },
          status: { in: ['PENDING', 'COMMITTED', 'RESOLVED'] },
          settledAt: null,
        });
        return data.overlap ? { id: 'open' } : null;
      },
    },
  } as unknown as Parameters<typeof assertFundingEligibility>[0];
  let time = now;
  t.mock.method(Date, 'now', () => time);
  const calls = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal);
    assert.equal(options.headers, undefined);
    assert.equal(options.method ?? 'GET', 'GET');
    if (url === 'https://gamma-api.polymarket.com/markets/17') return Response.json(data.gamma);
    if (url === 'https://clob.polymarket.com/clob-markets/' + conditionId)
      return Response.json({
        c: conditionId,
        ao: true,
        v: 'v1',
        t: [
          { t: '21', o: 'Yes' },
          { t: '22', o: 'No' },
        ],
        fd: { r: data.fee, e: 1, to: true },
      });
    assert.equal(url, 'https://clob.polymarket.com/book?token_id=22');
    time = data.timeAfterQuote;
    return Response.json({
      asset_id: data.bookToken,
      market: conditionId,
      asks: [{ price: 0.5, size: data.liquidity }],
    });
  });
  const run = (patch: Partial<Parameters<typeof assertFundingEligibility>[1]> = {}) =>
    assertFundingEligibility(tx, { ...request, ...patch });
  return { run, data, calls };
}

test('funding checks the exact CTF side and its 1 pUSD principal against public liquidity', async (t) => {
  const { run, calls } = fixture(t);
  assert.deepEqual(await run(), {
    conditionId,
    clubSlug: payload.clubSlug,
    marketId: '17',
    targetTokenId: '22',
    targetOutcome: 'No',
    marketSlug: null,
    marketTitle: market.question,
    marketEndAt: new Date(market.endDate),
    expiresAt: request.expiresAt,
  });
  assert.equal(calls.mock.callCount(), 3);
});

test('orders, payload, post clock, expiry, ID and current club binding gate all market requests', async (t) => {
  const { run, data, calls } = fixture(t);
  delete process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED;
  await assert.rejects(run(), /enabled orders/);
  process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED = 'true';
  await assert.rejects(run({ id: 'another' }), /Invalid funding prediction/);
  await assert.rejects(run({ payload: { ...payload, amount: 1 } }), /Invalid funding prediction/);
  const changed = { ...source, postedAt: new Date(now - 1000).toISOString() };
  await assert.rejects(run({ payload: { ...payload, source: changed } }), /lifetime/);
  await assert.rejects(run({ expiresAt: new Date(now) }), /lifetime/);
  await assert.rejects(run({ expiresAt: new Date(posted + MAX_SOURCE_AGE_MS + 1) }), /lifetime/);
  for (const handle of ['renamed', '']) {
    data.author = handle;
    await assert.rejects(run(), /source/);
  }
  assert.equal(calls.mock.callCount(), 0);
});

test('changed or closed contracts, reversed outcomes and existing positions block top-ups', async (t) => {
  const { run, data } = fixture(t);
  for (const change of [
    { description: 'Different terms' },
    { closed: true },
    { id: '18' },
    { outcomes: ['No', 'Yes'] },
    { version: 'v2' },
  ]) {
    data.gamma = { ...market, ...change };
    await assert.rejects(run(), /changed or closed/);
  }
  data.gamma = { ...market };
  await assert.rejects(run({ expiresAt: new Date(now + 3_600_001) }), /changed or closed/);
  await assert.rejects(
    run({ payload: { ...payload, outcome: 'Other' } }),
    /Invalid funding outcome/
  );
  data.overlap = true;
  await assert.rejects(run(), /active prediction/);
});

test('unsupported fees, mismatched books, thin liquidity and expiry during a quote fail closed', async (t) => {
  const { run, data } = fixture(t);
  data.fee = 0.06;
  await assert.rejects(run(), { code: 'FEE_QUOTE_UNAVAILABLE' });
  data.fee = 0.05;
  data.bookToken = '21';
  await assert.rejects(run(), { code: 'FEE_QUOTE_UNAVAILABLE' });
  data.bookToken = '22';
  data.liquidity = 1.99;
  await assert.rejects(run(), { code: 'INSUFFICIENT_LIQUIDITY' });
  data.liquidity = 2;
  data.timeAfterQuote = request.expiresAt.getTime();
  await assert.rejects(run(), /expired while quoting/);
});
