'use strict';
// Each assertion describes the desired behavior. These should fail before their corresponding fixes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  db,
  worker,
  request,
  ctx,
  round,
  deposits,
  post,
  fakeTransfer,
  hash,
} = require('./fixtures.cjs');
const { buildExposureSeries } = require('@/lib/exposure');
const home = require('@/app/api/home/route');
const routes = [
  ['', require('@/app/api/clubs/[slug]/route')],
  ['/balance', require('@/app/api/clubs/[slug]/balance/route')],
  ['/predictions', require('@/app/api/clubs/[slug]/predictions/route')],
];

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
  assert.equal((await headline()).medianSimpleReturn30d, -0.1);
});

for (const [suffix, route] of routes) {
  for (const user of [null, 'visitor']) {
    test(
      (user || 'anonymous') + ' cannot read a private club ' + (suffix || '/details'),
      async () => {
        const read = (who) => route.GET(request(who, 'GET', undefined, suffix), ctx);
        assert.equal((await read('member')).status, 200, 'An active member should retain access');
        const res = await read(user);
        assert.ok(
          [401, 403, 404].includes(res.status),
          'Private response status was ' + res.status
        );
        const body = await res.text();
        assert.ok(!body.includes('private-round'), 'Denial still leaks a prediction');
      }
    );
  }
}

test('two simultaneous deposit confirmations for one transfer credit exactly once', async (t) => {
  const tx = hash(30);
  const calls = fakeTransfer(t, tx, { parallel: true });
  const results = await Promise.all([post(tx), post(tx)]);
  assert.ok(
    results.some((r) => r.ok),
    'No confirmation succeeded'
  );
  const rows = await deposits(tx);
  t.diagnostic(
    'Statuses ' +
      results.map((r) => r.status).join('/') +
      ', verifications ' +
      calls() +
      ', ledger credits ' +
      rows.length
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, '1000000');
  assert.ok(
    results.every((r) => r.ok || r.status === 409),
    'Retry caused an internal error'
  );
});

test('a different member cannot claim success by replaying someone else’s deposit hash', async (t) => {
  const tx = hash(31);
  fakeTransfer(t, tx);
  assert.equal((await post(tx)).status, 200);
  const other = await post(tx, 'member');
  assert.ok(
    other.status >= 400 && other.status < 500,
    'Mismatched replay status was ' + other.status
  );
  assert.deepEqual(
    (await deposits(tx)).map((d) => d.userId),
    ['admin']
  );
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
      metadata: type === 'ADJUSTMENT' ? { source: 'prediction-round-cancelled-reversal' } : null,
    }));
    assert.equal(buildExposureSeries(entries, 7).at(-1).market, expected);
  });
}

test('a third committed round gets inspected despite two older unresolved rounds', async (t) => {
  for (const [i, id] of ['A', 'B', 'C'].entries()) {
    await round(id, 'COMMITTED', { time: new Date(Date.now() - (3 - i) * 1000) });
  }
  const pages = [];
  for (let poll = 0; poll < 3; poll++) {
    const candidates = await worker.listRoundsToResolve(2);
    pages.push(candidates.map((r) => r.id));
  }
  t.diagnostic('Selected pages ' + JSON.stringify(pages));
  assert.ok(pages.flat().includes('C'), 'Round C never inspected');
});
