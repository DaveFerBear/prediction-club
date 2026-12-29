'use strict';
const { before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { db, round, request, hash, addr } = require('./fixtures.cjs');
const { Prisma } = require('@prediction-club/db');
const { GET } = require('@/app/api/admin/overview/route');
const session = require('@/app/api/auth/session/route');
const { loadAdminOverview } = require('@/lib/admin-overview');

const hour = 3_600_000;
const end = Math.floor(Date.now() / hour) * hour - hour / 2;
const ago = (hours) => new Date(end - hours * hour);
const position = (id, data) => db.predictionRoundMember.update({ where: { id }, data });
const tracksReceipts = 'filledShares' in Prisma.PredictionRoundMemberScalarFieldEnum;
const fill = tracksReceipts
  ? { orderStatus: 'CONFIRMED', filledShares: '2000000' }
  : { orderStatus: 'matched', orderId: hash(11), orderSizeMatched: '2.00' };

async function seedPicks() {
  await db.user.update({ where: { id: 'visitor' }, data: { role: 'ADMIN' } });
  await db.predictionRound.update({
    where: { id: 'private-round' },
    data: { createdAt: ago(1), commentary: 'sensitive-note' },
  });
  await round('partial', 'PENDING', { time: ago(2), userIds: ['admin', 'member', 'visitor'] });
  await position('partial-admin', { ...fill, commitAmount: '978901', orderId: hash(12) });
  await position('partial-member', { orderStatus: 'delayed', orderId: hash(13) });
  await position('partial-visitor', {
    orderStatus: 'RELEASED',
    commitAmount: '0',
    settledAt: ago(1),
  });
  await round('unverified', tracksReceipts ? 'COMMITTED' : 'PENDING', { time: ago(3) });
  await position('unverified-admin', {
    orderStatus: tracksReceipts ? 'matched' : 'delayed',
    orderId: hash(14),
  });
  await round('cancelled', 'CANCELLED', { time: ago(4) });
  await round('legacy', 'COMMITTED', { time: ago(24), asset: 'USDC.e' });
  await position('legacy-admin', { orderSizeMatched: '2.50' });
  await round('paid', 'RESOLVED', { time: ago(5), paid: '1120100' });
  await db.predictionRound.update({ where: { id: 'paid' }, data: { settledAt: ago(1) } });
  await round('settling', 'RESOLVED', { time: ago(6), userIds: ['admin', 'member'] });
  await position('settling-admin', { ...fill, settledAt: ago(1), payoutAmount: '2000000' });
  await position('settling-member', fill);
  await db.predictionRound.update({
    where: { id: 'settling' },
    data: { redemptionError: 'sensitive-error' },
  });
  await round('old-open', 'COMMITTED', { time: ago(31 * 24) });
  await position('old-open-admin', fill);

  // Two clubs can hold separate positions on the same market.
  const club = 'second-club';
  await db.club.create({ data: { id: club, slug: club, name: 'Second club', isPublic: true } });
  await round('shared-market', 'COMMITTED', { club, time: ago(0) });
  await position('shared-market-admin', fill);
  await db.predictionRound.update({
    where: { id: 'shared-market' },
    data: { conditionId: 'cond-partial', marketId: 'partial', marketSlug: 'partial' },
  });

  // Equal timestamps just outside the 24h window cross a page boundary in the 7d view.
  const time = new Date(ago(24).getTime() - 1);
  for (let i = 1; i <= 4; i++) {
    await round('past-' + i, 'SETTLED', { club, time, paid: '1000000' });
  }
}

async function overview(query = '') {
  const response = await GET(request('visitor', 'GET', undefined, query));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('vary'), 'Cookie');
  return (await response.json()).data;
}

describe('admin overview', () => {
  before(seedPicks);

  test('checks the current user role on every request with the same session cookie', async () => {
    const req = request('member');
    const role = async () => (await (await session.GET(req)).json()).data.user.role;
    assert.equal(await role(), 'USER');
    assert.equal((await GET(req)).status, 403);
    await db.user.update({ where: { id: 'member' }, data: { role: 'ADMIN' } });
    assert.equal(await role(), 'ADMIN');
    assert.equal((await GET(req)).status, 200);
    await db.user.update({ where: { id: 'member' }, data: { role: 'USER' } });
    assert.equal(await role(), 'USER');
    assert.equal((await GET(req)).status, 403);
  });

  test('keeps system access separate from club administration', async () => {
    const clubAdmin = await (await session.GET(request('admin'))).json();
    assert.equal(clubAdmin.data.user.role, 'USER');
    for (const [user, status] of [
      [null, 401],
      ['deleted', 401],
      ['admin', 403],
      ['member', 403],
    ]) {
      const response = await GET(request(user));
      assert.equal(response.status, status);
      assert.equal((await response.json()).data, undefined);
    }
    const data = await overview();
    assert.equal(data.range, '7d');
    assert.equal(data.recent.items.find((item) => item.id === 'partial').club.isPublic, false);
    const payload = JSON.stringify(data);
    for (const secret of [
      'sensitive-',
      'org-visitor',
      hash(12),
      hash(13),
      hash(14),
      addr(20),
      addr(3),
    ])
      assert.ok(!payload.includes(secret));
    assert.doesNotMatch(payload, /userId|orderId|turnkey|walletAddress|apiSecret/i);
  });

  test('separates actual position cost, unsettled orders and original reservations', async () => {
    const data = await loadAdminOverview({ range: '24h', filter: 'all', page: 1 }, ago(0));
    const rows = Object.fromEntries(data.recent.items.map((item) => [item.id, item]));
    assert.deepEqual(data.summary, {
      activeClubs: 2,
      clubPicks: 8,
      placed: 5,
      cost: '5978901',
      settled: 2,
      pnl: '1120100',
    });
    assert.equal(rows.partial.participants, 3);
    assert.equal(rows.partial.filled, 1);
    assert.equal(rows.partial.awaiting, 1);
    assert.equal(rows.partial.pendingCost, '1000000');
    assert.equal(rows.partial.cost, '978901');
    assert.equal(rows.partial.shares, '2000000');
    assert.equal(rows.legacy.shares, '2500000');
    assert.equal(rows.legacy.historical, true);
    assert.equal(rows.paid.status, 'SETTLED');
    assert.equal(rows.settling.openCost, '1000000');
    for (const id of ['private-round', 'unverified', 'cancelled']) {
      assert.equal(rows[id].kind, 'unfilled');
      assert.equal(rows[id].cost, '0');
    }
    assert.equal(rows.unverified.submitting, true);
    assert.equal(rows.cancelled.awaiting, 0);
    assert.equal(rows.cancelled.pendingCost, '0');
    assert.equal(rows['old-open'], undefined);
    assert.equal(data.system.open, 4);
    assert.equal(data.system.openMarkets, 3);
    assert.equal(data.system.openCost, '3978901');
    assert.equal(data.system.awaiting, 3);
    assert.equal(data.system.pendingCost, '3000000');
    assert.equal(data.system.resolving, 1);
    assert.equal(data.system.errors, 1);

    const chart = data.activity;
    assert.equal(chart.length, 25);
    assert.equal(chart[0].placed, 1);
    assert.equal(chart.at(-1).placed, 1);
    chart.forEach((point, i) => assert.equal(point.time, end - hour / 2 + (i - 24) * hour));
    for (const [key, total] of Object.entries({
      placed: 5,
      unfilled: 3,
      cost: 5978901,
    }))
      assert.equal(
        chart.reduce((sum, point) => sum + BigInt(point[key]), 0n),
        BigInt(total)
      );
  });

  test('filters and paginates without truncating chart or totals', async () => {
    const first = await overview('?filter=all');
    const last = await overview('?page=99');
    assert.equal(first.recent.total, 12);
    assert.equal(first.recent.items.length, 10);
    assert.equal(last.recent.page, 2);
    assert.deepEqual(
      last.recent.items.map((item) => item.id),
      ['past-2', 'past-1']
    );
    assert.equal(first.recent.items[0].club.name, 'Second club');
    assert.equal(first.summary.clubPicks, 12);
    assert.deepEqual(last.summary, first.summary);
    assert.equal(
      first.activity.reduce((n, point) => n + point.placed + point.unfilled, 0),
      12
    );
    for (const [filter, count] of [
      ['placed', 9],
      ['unfilled', 3],
    ]) {
      const result = await overview('?filter=' + filter);
      assert.equal(result.recent.total, count);
      assert.ok(result.recent.items.every((item) => item.kind === filter));
      assert.deepEqual(result.summary, first.summary);
    }
    for (const query of ['?range=all', '?filter=predictor', '?page=0', '?page=1.5']) {
      assert.equal((await GET(request('visitor', 'GET', undefined, query))).status, 400);
    }
  });

  test('keeps zero totals and a valid first page for an empty window', async () => {
    const data = await loadAdminOverview({ range: '24h', filter: 'all', page: 3 }, ago(72));
    assert.deepEqual(data.summary, {
      activeClubs: 0,
      clubPicks: 0,
      placed: 0,
      cost: '0',
      settled: 0,
      pnl: '0',
    });
    assert.deepEqual(data.recent, { filter: 'all', page: 1, pages: 1, total: 0, items: [] });
    assert.ok(data.activity.every((p) => !p.placed && !p.unfilled && p.cost === '0'));
  });
});
