'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, ctx, round } = require('./fixtures.cjs');
const home = require('@/app/api/home/route');
const { buildExposureSeries } = require('@/lib/exposure');

async function headline() {
  const response = await home.GET();
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.ok(
    !data.clubs.some((c) => c.id === ctx.params.slug),
    'Public club list includes a private club'
  );
  return data.kpis;
}

test('no public activity means no public clubs or volume', async () => {
  const k = await headline();
  assert.deepEqual([k.publicClubCount, k.totalAllTimeVolume], [0, '0']);
});
test('the median includes both negative and positive returns', async () => {
  for (const payout of ['500000', '900000', '1200000']) {
    const club = 'public-' + payout;
    await db.club.create({ data: { id: club, name: club, slug: club, isPublic: true } });
    await round('r' + payout, 'SETTLED', { club, paid: payout });
  }
  await round('excluded', 'CANCELLED', { club: 'public-500000' });
  const k = await headline();
  assert.equal(k.medianSimpleReturn30d, -0.1);
  assert.equal(k.totalAllTimeVolume, '3000000');
  assert.equal(k.publicClubCount, 3);
});

test('home previews only the latest public pick and reports legacy payouts as settled', async () => {
  const club = 'preview';
  for (const id of [club, 'no-picks']) {
    await db.club.create({ data: { id, slug: id, name: id, isPublic: true } });
  }
  const time = new Date('2025-01-02T12:00:00.000Z');
  await round('latest', 'RESOLVED', { club, time });
  await round('older', 'SETTLED', { club, time: new Date('2025-01-01T12:00:00.000Z') });
  await db.predictionRound.update({
    where: { id: 'latest' },
    data: {
      marketTitle: 'Will it snow?',
      commentary: 'A cold front is moving in.',
      outcome: 'Yes',
      resolvedAt: time,
      settledAt: time,
    },
  });
  const { data } = await (await home.GET()).json();
  assert.doesNotMatch(JSON.stringify(data), /private-round|private-fixture/);
  assert.equal(data.clubs.find((c) => c.id === 'no-picks').latestPick, null);
  assert.deepEqual(data.clubs.find((c) => c.id === club).latestPick, {
    id: 'latest',
    marketTitle: 'Will it snow?',
    marketEndAt: null,
    commentary: 'A cold front is moving in.',
    targetOutcome: 'Yes',
    outcome: 'Yes',
    status: 'SETTLED',
    createdAt: time.toISOString(),
    resolvedAt: time.toISOString(),
  });
});

for (const [name, rows, expected] of [
  ['zero payout closes the loss', [['COMMIT', -1, 'A', 'SETTLED']], 0],
  [
    'refund closes the cancelled stake',
    [
      ['COMMIT', -1, 'A', 'CANCELLED'],
      ['ADJUSTMENT', 1, 'A', 'CANCELLED'],
    ],
    0,
  ],
  [
    'a win cannot close a different open position',
    [
      ['COMMIT', -1, 'A', 'SETTLED'],
      ['COMMIT', -1, 'B', 'COMMITTED'],
      ['PAYOUT', 2, 'A', 'SETTLED'],
    ],
    1,
  ],
]) {
  test(name, () => {
    const instant = Date.now() - 5000;
    const entries = [['DEPOSIT', 2], ...rows].map(([type, dollars, id, status], i) => ({
      type,
      amount: String(dollars * 1000000),
      createdAt: new Date(instant + i).toISOString(),
      asset: 'pUSD',
      userId: 'admin',
      predictionRoundId: id || null,
      predictionRound: id
        ? {
            id,
            status,
            settledAt: status === 'SETTLED' ? new Date(instant + 100).toISOString() : null,
          }
        : null,
      isCancellationReversal: type === 'ADJUSTMENT',
    }));
    assert.equal(buildExposureSeries(entries, 7).at(-1).market, expected);
  });
}

test('only the matching stake leaves exposure on its closing date, even across the chart boundary', () => {
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const rows = [
    { type: 'DEPOSIT', amount: '3000000', createdAt: day(10) },
    {
      type: 'COMMIT',
      amount: '-1000000',
      createdAt: day(9),
      predictionRoundId: 'A',
      predictionRound: { status: 'SETTLED', settledAt: day(1) },
    },
    {
      type: 'COMMIT',
      amount: '-1000000',
      createdAt: day(9),
      predictionRoundId: 'B',
      predictionRound: { status: 'RESOLVED', settledAt: null },
    },
    {
      type: 'ADJUSTMENT',
      amount: '200000',
      createdAt: day(2),
      predictionRoundId: 'B',
      isCancellationReversal: false,
    },
  ];
  assert.deepEqual(
    buildExposureSeries(rows.reverse(), 4).map((p) => [p.wallet, p.market]),
    [
      [1, 2],
      [1.2, 2],
      [1.2, 1],
      [1.2, 1],
    ]
  );
});

test('Safe display and slider floor to cents while exact orders respect the last micro', () => {
  const { stakeBudget } = require('@/lib/stake-budget');
  const b = stakeBudget('1369862', '1.369862');
  assert.equal(b.display, '1.36');
  assert.equal(b.maxCents, 136);
  assert.equal(b.sliderCents, 136);
  assert.equal(b.micros, 1369862n);
  assert.equal(stakeBudget('1369862', '1.369863').micros, null);
  assert.equal(stakeBudget('999999', '1').micros, null);
  assert.equal(stakeBudget('1000000', '1').micros, 1000000n);
  assert.equal(stakeBudget(null, '1').micros, null);
});

test('web and agent orders reject implicit rounding before committing funds', () => {
  const { stakeBudget } = require('@/lib/stake-budget');
  const { parseUsdcToBaseUnits } = require('@/scripts/agents/shared');
  for (const amount of ['1.0000009', '1.0000001', '1e3', '-1', '0.999999', '']) {
    assert.equal(stakeBudget('10000000', amount).micros, null);
    assert.throws(() => parseUsdcToBaseUnits(amount));
  }
  assert.equal(parseUsdcToBaseUnits('1.000001'), 1000001n);
});
