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
