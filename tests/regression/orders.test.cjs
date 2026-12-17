'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, worker, round, entries, addr, hash } = require('./fixtures.cjs');
const { runOnce } = require('../../apps/chainworker/src/poll');
const {
  PolymarketController: market,
} = require('../../apps/chainworker/src/controllers/PolymarketController');
const {
  BelowMinimumBuyError,
  NoFillError,
} = require('../../apps/chainworker/src/controllers/ctf-order');

const members = ['admin', 'member'];
const order = { orderId: hash(7), orderStatus: 'matched', orderPrice: '0.50' };
const win = {
  isResolved: true,
  winnerTokenId: '1',
  outcome: 'Yes',
  resolvedAt: new Date(),
  tokens: [
    { tokenId: '1', outcome: 'Yes', winner: true },
    { tokenId: '2', outcome: 'No', winner: false },
  ],
};
const read = (id) =>
  db.predictionRound.findUniqueOrThrow({
    where: { id },
    include: { members: { orderBy: { id: 'asc' } } },
  });
const poll = () => runOnce('full', 50);

// Keep this fixture's worker queue independent across tests without deleting ledger history.
async function pending(t, id, userIds = members) {
  await db.predictionRound.updateMany({
    where: { status: { in: ['PENDING', 'COMMITTED'] } },
    data: { status: 'CANCELLED' },
  });
  t.mock.method(global, 'fetch', async (url) => {
    assert.equal(url, 'https://polymarket.com/api/geoblock');
    return Response.json({ blocked: false, country: 'DE' });
  });
  t.mock.method(market, 'missingMemberFields', () => []);
  t.mock.method(market, 'fetchMarketResolutionDetails', async () => win);
  return round(id, 'PENDING', { userIds });
}

for (const afterPost of [true, false]) {
  test(
    'a matched order survives a later ' + (afterPost ? 'FOK rejection' : 'below-minimum amount'),
    async (t) => {
      const { id } = await pending(t, afterPost ? 'fok' : 'minimum');
      let posts = 0,
        paid = 0;
      t.mock.method(market, 'placeMarketOrder', async ({ member, beforeSubmit }) => {
        if (member.userId === 'member' && !afterPost) throw new BelowMinimumBuyError();
        await beforeSubmit();
        posts++;
        if (member.userId === 'member') throw new NoFillError();
        return order;
      });
      const resolving = t.mock.method(market, 'fetchMarketResolution', async () => ({
        isResolved: false,
      }));
      t.mock.method(market, 'redeemWinningPosition', async ({ member }) => {
        assert.equal(member.userId, 'admin');
        paid++;
        return {
          asset: 'pUSD',
          payoutAmount: '1750000',
          redemptionTxHash: hash(afterPost ? 8 : 9),
          redeemedAt: new Date(),
        };
      });
      assert.equal(await poll(), 0);
      const submitted = await read(id);
      assert.equal(submitted.status, 'COMMITTED');
      assert.equal(submitted.stakeTotal, '1000000');
      const [, released] = submitted.members;
      assert.equal(released.orderStatus, 'RELEASED');
      assert.equal(released.commitAmount, '0');
      assert.ok(released.settledAt);
      assert.equal(released.pnlAmount, '0');
      resolving.mock.mockImplementation(async () => win);
      assert.equal(await poll(), 0);
      assert.equal(await poll(), 0);
      assert.equal(posts, afterPost ? 2 : 1);
      assert.equal(paid, 1);
      assert.equal((await read(id)).status, 'SETTLED');
      assert.equal((await entries(id, 'COMMIT')).length, 2);
      const refunds = await entries(id, 'ADJUSTMENT');
      assert.deepEqual(
        refunds.map((e) => [e.userId, e.amount, e.asset]),
        [['member', '1000000', 'pUSD']]
      );
      const payouts = await entries(id, 'PAYOUT');
      assert.deepEqual(
        payouts.map((e) => [e.userId, e.amount]),
        [['admin', '1750000']]
      );
    }
  );
}

test('a restart after the first match and market expiry releases only unsubmitted reservations', async (t) => {
  const { id } = await pending(t, 'expiry');
  await worker.claimOrder(id + '-admin');
  await worker.updateMemberOrder(id + '-admin', order);
  await db.predictionRound.update({ where: { id }, data: { marketEndAt: new Date(0) } });
  const no = {
    ...win,
    winnerTokenId: '2',
    outcome: 'No',
    tokens: win.tokens.map((token) => ({ ...token, winner: !token.winner })),
  };
  market.fetchMarketResolutionDetails.mock.mockImplementation(async () => no);
  const buys = t.mock.method(market, 'placeMarketOrder', async () =>
    assert.fail('already expired')
  );
  assert.equal(await poll(), 0);
  assert.equal(buys.mock.callCount(), 0);
  const closed = await read(id);
  assert.equal(closed.status, 'SETTLED');
  assert.deepEqual(
    closed.members.map((m) => m.pnlAmount),
    ['-1000000', '0']
  );
  assert.equal((await entries(id, 'PAYOUT')).length, 0);
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 1);
});

test('a timeout after submission blocks both retry and refund even after expiry', async (t) => {
  const { id } = await pending(t, 'uncertain');
  const buys = t.mock.method(market, 'placeMarketOrder', async ({ beforeSubmit, member }) => {
    await beforeSubmit();
    if (member.userId === 'member') throw new Error('no response');
    return order;
  });
  assert.equal(await poll(), 1);
  await db.predictionRound.update({ where: { id }, data: { marketEndAt: new Date(0) } });
  assert.equal(await poll(), 1);
  const current = await read(id);
  assert.equal(current.status, 'PENDING');
  assert.deepEqual(
    current.members.map((m) => m.orderStatus),
    ['matched', 'SUBMITTING']
  );
  assert.equal(buys.mock.callCount(), 2);
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
});

test('a delayed ID is reconciled only with a matching authenticated order, without a second POST', async (t) => {
  const { id } = await pending(t, 'delayed', ['admin']);
  const buys = t.mock.method(market, 'placeMarketOrder', async ({ beforeSubmit }) => {
    await beforeSubmit();
    return { ...order, orderStatus: 'delayed' };
  });
  const response = {
    id: order.orderId,
    status: 'MATCHED',
    maker_address: addr(21),
    asset_id: '1',
    market: 'cond-delayed',
    side: 'BUY',
    order_type: 'FOK',
    price: '0.5',
    size_matched: '2',
    original_size: '2',
  };
  t.mock.method(market, 'getStoredPolymarketCreds', () => ({}));
  t.mock.method(market, 'buildClient', () => ({
    getOrder: async (id) => {
      assert.equal(id, order.orderId);
      return response;
    },
  }));
  t.mock.method(market, 'fetchMarketResolution', async () => ({ isResolved: false }));
  assert.equal(await poll(), 1);
  assert.equal(await poll(), 1);
  assert.equal((await read(id)).members[0].orderStatus, 'delayed');
  response.maker_address = addr(20);
  assert.equal(await poll(), 0);
  const recovered = await read(id);
  assert.equal(recovered.status, 'COMMITTED');
  assert.equal(recovered.members[0].orderStatus.toLowerCase(), 'matched');
  assert.equal(buys.mock.callCount(), 1);
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
});

test('a closed market with no local expiry releases reservations before signing', async (t) => {
  const { id } = await pending(t, 'closed');
  const conditionId = hash(30);
  await db.predictionRound.update({ where: { id }, data: { conditionId } });
  global.fetch.mock.mockImplementation(async (url) => {
    if (url === 'https://polymarket.com/api/geoblock')
      return Response.json({ blocked: false, country: 'DE' });
    assert.equal(url, 'https://clob.polymarket.com/markets/' + conditionId);
    return Response.json({
      version: 'v1',
      condition_id: conditionId,
      neg_risk: false,
      closed: true,
      accepting_orders: false,
      tokens: [
        { token_id: '1', outcome: 'Yes', winner: true },
        { token_id: '2', outcome: 'No', winner: false },
      ],
    });
  });
  assert.equal(await poll(), 0);
  assert.equal((await read(id)).status, 'CANCELLED');
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 2);
});

test('only one concurrent partial close can release the unsubmitted commitments', async (t) => {
  const { id } = await pending(t, 'partial-race', [...members, 'visitor']);
  await worker.claimOrder(id + '-admin');
  await worker.updateMemberOrder(id + '-admin', order);
  await worker.claimOrder(id + '-member');
  await assert.rejects(
    worker.commitPartialRound(id, 'stale expiry read'),
    /outstanding submission/
  );
  await assert.rejects(worker.markRoundCommitted(id), { code: 'P2025' });
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
  const close = () => worker.commitPartialRound(id, 'FOK rejection', id + '-member');
  const result = await Promise.allSettled([close(), close()]);
  assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(result.find((r) => r.status === 'rejected').reason.code, 'P2025');
  assert.deepEqual((await entries(id, 'ADJUSTMENT')).map((e) => e.userId).sort(), [
    'member',
    'visitor',
  ]);
  await assert.rejects(worker.claimOrder(id + '-visitor'), { code: 'P2025' });
  assert.deepEqual(
    (await worker.getRoundMembers(id)).map((m) => m.userId),
    ['admin']
  );
});

test('a legacy settlement timestamp blocks stale claims and cancellations', async (t) => {
  const { id } = await pending(t, 'stale');
  await db.predictionRound.update({ where: { id }, data: { settledAt: new Date() } });
  await assert.rejects(worker.claimOrder(id + '-admin'), { code: 'P2025' });
  await assert.rejects(worker.cancelRoundAndRevertCommits(id, 'stale read'), { code: 'P2025' });
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
});
