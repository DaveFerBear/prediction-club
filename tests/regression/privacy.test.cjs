'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, request, ctx, addr, hash } = require('./fixtures.cjs');
const detail = require('@/app/api/clubs/[slug]/route');
const balance = require('@/app/api/clubs/[slug]/balance/route');
const predictions = require('@/app/api/clubs/[slug]/predictions/route');
const { generateMetadata } = require('@/app/clubs/[slug]/layout');
const { default: preview } = require('@/app/clubs/[slug]/opengraph-image');
const personal = require('@/app/api/user/balance/route');
const profile = require('@/app/api/profile/wallets/route');
const apply = require('@/app/api/clubs/[slug]/apply/route');
const wallet = require('@/app/api/clubs/[slug]/wallet/route');
const applications = require('@/app/api/clubs/[slug]/applications/route');

const slug = ctx.params.slug;
const missing = { params: { slug: 'missing' } };

async function read(route, viewer) {
  const response = await route.GET(request(viewer), ctx);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  return (await response.json()).data;
}

async function assertHidden(viewer) {
  const routes = [detail, balance, predictions];
  if (viewer) routes.push(wallet, applications);
  for (const route of routes) {
    const denied = await route.GET(request(viewer), ctx);
    const absent = await route.GET(request(viewer), missing);
    assert.equal(denied.status, 404);
    assert.equal(absent.status, denied.status);
    assert.match(denied.headers.get('cache-control'), /no-store/);
    assert.deepEqual(await denied.json(), await absent.json());
  }
}

test('public views show club activity without addresses, secrets or raw ledger records', async () => {
  await db.club.update({ where: { slug }, data: { isPublic: true } });
  try {
    await db.predictionRound.update({
      where: { id: 'private-round' },
      data: { redemptionError: 'sensitive diagnostic' },
    });
    await db.ledgerEntry.updateMany({
      where: { clubId: slug },
      data: { txHash: hash(42), metadata: { details: 'sensitive diagnostic' } },
    });
    assert.match((await generateMetadata(ctx)).title, /Fixture/);
    const member = await read(detail, 'admin');
    assert.ok(member.members.some((m) => m.user.walletAddress === addr(1)));
    for (const viewer of [null, 'visitor']) {
      const club = await read(detail, viewer);
      assert.equal(club.members.length, 2);
      assert.ok(club.members.every((m) => m.user.walletAddress === null));
      assert.ok(club.members.some((m) => m.role === 'ADMIN'));
      const rounds = await read(predictions, viewer);
      assert.equal(rounds.items[0].totalCommit, '1000000');
      const chart = await read(balance, viewer);
      assert.equal(chart.balance, '-1000000');
      assert.deepEqual(Object.keys(chart.history[0]).sort(), [
        'amount',
        'createdAt',
        'isCancellationReversal',
        'predictionRound',
        'predictionRoundId',
        'type',
      ]);
      assert.deepEqual(chart.history[0].predictionRound, { status: 'PENDING', settledAt: null });
      const exposed = JSON.stringify([club, rounds, chart]);
      for (const secret of [addr(1), addr(20), hash(42), 'sensitive diagnostic']) {
        assert.ok(!exposed.includes(secret));
      }
    }
  } finally {
    await db.club.update({ where: { slug }, data: { isPublic: false } });
  }
  await assertHidden(null);
  assert.deepEqual(await generateMetadata(ctx), await generateMetadata(missing));
  for (const context of [ctx, missing]) {
    const response = await preview(context);
    assert.equal(response.status, 404);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(await response.text(), '');
  }
});

test('a pending application grants no read access, even with the correct slug', async () => {
  const response = await apply.POST(request('visitor', 'POST', {}), ctx);
  assert.equal(response.status, 201);
  await assertHidden('visitor');
});

test('former members retain personal records without access to current private club data', async () => {
  const where = { clubId_userId: { clubId: slug, userId: 'admin' } };
  try {
    for (const status of ['INACTIVE', 'REMOVED']) {
      await db.clubMember.update({ where, data: { status } });
      await assertHidden('admin');
      const ledger = await read(personal, 'admin');
      assert.equal(ledger.balance, '-1000000');
      assert.equal(ledger.history.length, 1);
      assert.equal(ledger.history[0].club, undefined);
      assert.equal(ledger.history[0].predictionRound, undefined);
      const { wallets } = await read(profile, 'admin');
      assert.equal(wallets[0].walletAddress, addr(20));
      assert.equal(wallets[0].club, null);
      assert.equal((await read(detail, 'member')).members.length, 1);
    }
  } finally {
    await db.clubMember.update({ where, data: { status: 'ACTIVE' } });
  }
});
