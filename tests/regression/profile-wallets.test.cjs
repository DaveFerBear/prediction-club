'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, round, request, addr } = require('./fixtures.cjs');
const profile = require('@/app/api/profile/wallets/route');

async function read(user) {
  const res = await profile.GET(request(user));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /no-store/);
  return (await res.json()).data;
}

test('profile stakes include only this member’s pending, live and unsettled commitments', async () => {
  assert.equal((await profile.GET(request(null))).status, 401);
  assert.equal((await read('member')).wallets[0].inPredictions, '0');
  await round('live', 'COMMITTED', { userIds: ['admin', 'member'] });
  await round('awaiting', 'RESOLVED', { asset: 'USDC.e' });
  await round('paid', 'SETTLED');
  await round('cancelled', 'CANCELLED');
  await round('partial', 'COMMITTED', { userIds: ['admin', 'member'] });
  await db.predictionRoundMember.update({
    where: { id: 'partial-admin' },
    data: { orderStatus: 'RELEASED' },
  });
  await round('member-paid', 'RESOLVED');
  await db.predictionRoundMember.update({
    where: { id: 'member-paid-admin' },
    data: { settledAt: new Date() },
  });
  await round('legacy-paid', 'RESOLVED');
  await db.predictionRound.update({
    where: { id: 'legacy-paid' },
    data: { settledAt: new Date() },
  });

  const admin = await read('admin');
  assert.equal(admin.inPredictions, '3000000'); // Includes the pending fixture.
  assert.equal(admin.wallets[0].inPredictions, admin.inPredictions);
  assert.equal((await read('member')).inPredictions, '2000000');
});

test('profile totals follow active memberships while preserving past balances', async () => {
  assert.deepEqual(await read('visitor'), { wallets: [], inPredictions: '0' });
  for (const [i, slug] of ['public-wallet', 'private-wallet'].entries()) {
    await db.club.create({
      data: {
        id: slug,
        slug,
        name: slug,
        isPublic: i === 0,
        members: { create: { userId: 'visitor' } },
        clubWallets: {
          create: {
            userId: 'visitor',
            turnkeyWalletAddress: addr(40 + i),
            polymarketSafeAddress: addr(50 + i),
            turnkeyWalletAccountId: slug,
            turnkeyDelegatedUserId: slug,
            turnkeyPolicyId: slug,
          },
        },
      },
    });
    await round(slug, 'COMMITTED', { club: slug, userIds: ['visitor'] });
    const amount = String(1000000 + i);
    await db.predictionRoundMember.update({
      where: { id: slug + '-visitor' },
      data: { commitAmount: amount },
    });
    await db.ledgerEntry.updateMany({
      where: { predictionRoundId: slug },
      data: { safeAddress: addr(50 + i), amount: '-' + amount },
    });
  }

  const active = await read('visitor');
  assert.equal(active.inPredictions, '2000001');
  assert.deepEqual(active.wallets.map((w) => w.inPredictions).sort(), ['1000000', '1000001']);
  await db.clubMember.updateMany({
    where: { userId: 'visitor', clubId: 'private-wallet' },
    data: { status: 'REMOVED' },
  });
  const removed = await read('visitor');
  assert.equal(removed.inPredictions, '1000000');
  const privateWallet = removed.wallets.find((w) => w.walletAddress === addr(51));
  assert.equal(privateWallet.club, null);
  assert.equal(privateWallet.inPredictions, null);
  assert.equal(privateWallet.balance, '-1000001');
  await db.clubMember.updateMany({
    where: { userId: 'visitor', clubId: 'public-wallet' },
    data: { status: 'INACTIVE' },
  });
  const inactive = await read('visitor');
  assert.equal(inactive.inPredictions, '0');
  assert.ok(inactive.wallets.every((w) => w.inPredictions === null));
  assert.ok(inactive.wallets.some((w) => w.club?.slug === 'public-wallet'));
});
