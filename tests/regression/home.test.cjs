'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, round, addr } = require('./fixtures.cjs');
const home = require('@/app/api/home/route');
const { computeClubPerformanceFromRounds } = require('@/lib/performance');

async function readHome() {
  const response = await home.GET();
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

async function publicClubs(t, ids) {
  await db.club.createMany({
    data: ids.map((id) => ({ id, slug: id, name: id, isPublic: true })),
  });
  t.after(async () => {
    await db.club.updateMany({ where: { id: { in: ids } }, data: { isPublic: false } });
  });
}

test('inactive clubs keep exact lifetime volume, counts and the latest pick', async (t) => {
  await publicClubs(t, ['old', 'cancelled']);
  const time = new Date(Date.now() - 45 * 86_400_000);
  await round('historical', 'SETTLED', { club: 'old', time });
  await round('void', 'CANCELLED', { club: 'cancelled' });
  await db.clubMember.createMany({
    data: [
      { clubId: 'old', userId: 'admin' },
      { clubId: 'old', userId: 'member', status: 'INACTIVE' },
    ],
  });
  const stake = 10n ** 25n + 1n;
  await db.ledgerEntry.updateMany({
    where: { predictionRoundId: 'historical' },
    data: { amount: (-stake).toString() },
  });
  const entry = { clubId: 'old', userId: 'admin', safeAddress: addr(20), asset: 'pUSD' };
  const adjustment = (amount, source) => ({
    ...entry,
    predictionRoundId: 'historical',
    type: 'ADJUSTMENT',
    amount,
    metadata: { source },
  });
  await db.ledgerEntry.createMany({
    data: [
      { ...entry, predictionRoundId: null, type: 'COMMIT', amount: '13' },
      adjustment('7', 'prediction-round-cancelled-reversal'),
      adjustment('100', 'unrelated'),
    ],
  });

  const { clubs, kpis } = await readHome();
  const [old, cancelled] = clubs;
  assert.equal(kpis.totalAllTimeVolume, (stake + 13n - 7n).toString());
  assert.equal(kpis.medianSimpleReturn30d, null);
  assert.equal(old.allTimeCommittedVolume, kpis.totalAllTimeVolume);
  assert.equal(cancelled.allTimeCommittedVolume, '0');
  assert.deepEqual(old._count, { members: 1, predictionRounds: 1 });
  assert.equal(old.latestPick.id, 'historical');
  assert.equal(cancelled.latestPick.status, 'CANCELLED');
  for (const club of clubs) {
    assert.deepEqual(club.performance, computeClubPerformanceFromRounds([]));
  }
});

test('all public clubs contribute to ranking and KPIs before the 24-card limit', async (t) => {
  const ids = Array.from({ length: 25 }, (_, i) => 'rank-' + String(i).padStart(2, '0'));
  await publicClubs(t, ids);
  for (const [i, club] of ids.entries()) {
    await round('pick-' + club, 'SETTLED', { club, paid: String(i * 1000000) });
  }
  const { clubs, kpis } = await readHome();
  assert.deepEqual(
    clubs.map((c) => c.id),
    ids.slice(1).reverse()
  );
  assert.equal(kpis.publicClubCount, 25);
  assert.equal(kpis.totalAllTimeVolume, '25000000');
  assert.equal(kpis.medianSimpleReturn30d, 11);

  await db.club.update({ where: { id: ids[24] }, data: { isPublic: false } });
  const updated = await readHome();
  assert.deepEqual(
    updated.clubs.map((c) => c.id),
    ids.slice(0, 24).reverse()
  );
  assert.equal(updated.kpis.totalAllTimeVolume, '24000000');
  assert.doesNotMatch(JSON.stringify(updated), /rank-24/);
});
