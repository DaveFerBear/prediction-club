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

const {
  claimOrder,
  recordTrade,
} = require('../../apps/chainworker/src/controllers/order-accounting');
const { buyReservations } = require('@/lib/buy-reservations');
const members = ['admin', 'member'];
let number = 0;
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
function confirmed(member) {
  return {
    status: 'confirmed',
    orderId: member.orderDigest,
    ids: ['fill'],
    cost: 1000000n,
    shares: 1750000n,
    hashes: [hash(157)],
    price: '0.57',
  };
}
async function claim(id, user, digest) {
  const r = await read(id);
  const m = (await worker.getRoundMembers(id)).find((m) => m.userId === user);
  return claimOrder(r, m ?? r.members.find((m) => m.userId === user), digest);
}
async function pending(t, id, userIds = members) {
  order.orderId = hash(++number);
  t.mock.method(market, 'readOrderOutcome', async (round, member) => {
    if (!member.orderId) throw Error('unknown order');
    return confirmed(member);
  });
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
        await beforeSubmit(member.userId === 'admin' ? order.orderId : hash(++number));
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
  await claim(id, 'admin', order.orderId);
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
    await beforeSubmit(member.userId === 'admin' ? order.orderId : hash(++number));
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
    ['CONFIRMED', 'SUBMITTING']
  );
  assert.equal(buys.mock.callCount(), 2);
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
});

test('a delayed ID is reconciled only with a matching authenticated order, without a second POST', async (t) => {
  const { id } = await pending(t, 'delayed', ['admin']);
  const buys = t.mock.method(market, 'placeMarketOrder', async ({ beforeSubmit }) => {
    await beforeSubmit(order.orderId);
    return { ...order, orderStatus: 'delayed' };
  });
  market.readOrderOutcome.mock.restore();
  const response = {
    associate_trades: [],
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
  // A delayed match can show up before its trades are visible on either feed.
  const feed = t.mock.fn(async (filter) => {
    assert.deepEqual(filter, { maker_address: addr(20), market: 'cond-delayed' });
    return [];
  });
  t.mock.method(market, 'buildClient', () => ({
    getTrades: feed,
    getOrder: async (id) => {
      assert.equal(id, order.orderId);
      return response;
    },
  }));
  t.mock.method(market, 'fetchMarketResolution', async () => ({ isResolved: false }));
  assert.equal(await poll(), 1);
  assert.equal(await poll(), 1);
  assert.equal((await read(id)).members[0].orderStatus, 'delayed');
  assert.equal(feed.mock.callCount(), 0);
  response.maker_address = addr(20);
  assert.equal(await poll(), 0);
  assert.equal(feed.mock.callCount(), 1);
  assert.equal((await read(id)).status, 'PENDING');
  t.mock.method(market, 'readOrderOutcome', async (r, m) => confirmed(m));
  assert.equal(await poll(), 0);
  const recovered = await read(id);
  assert.equal(recovered.status, 'COMMITTED');
  assert.equal(recovered.members[0].orderStatus, 'CONFIRMED');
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
  await claim(id, 'admin', order.orderId);
  await worker.updateMemberOrder(id + '-admin', order);
  const [admin] = await worker.getRoundMembers(id);
  await recordTrade(await read(id), admin, confirmed(admin));
  await claim(id, 'member', hash(++number));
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
  await assert.rejects(claim(id, 'visitor', hash(++number)), { code: 'P2025' });
  assert.deepEqual(
    (await worker.getRoundMembers(id)).map((m) => m.userId),
    ['admin']
  );
});

test('a legacy settlement timestamp blocks stale claims and cancellations', async (t) => {
  const { id } = await pending(t, 'stale');
  await db.predictionRound.update({ where: { id }, data: { settledAt: new Date() } });
  await assert.rejects(claim(id, 'admin', hash(++number)), { code: 'P2025' });
  await assert.rejects(worker.cancelRoundAndRevertCommits(id, 'stale read'), { code: 'P2025' });
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
});

const { reconcileBuy } = require('../../apps/chainworker/src/controllers/ctf-fill');
const { finalizedReceipt } = require('../../apps/chainworker/src/controllers/finalized-receipt');
const { POLYMARKET_CONTRACTS: contracts } = require('@prediction-club/shared/polymarket-contracts');
const {
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  parseAbi,
  toHex,
  zeroHash,
} = require('viem');

function simulatedExchange(t, id) {
  const safe = addr(20);
  const tx = hash(931);
  const block = { number: 120n, hash: hash(120) };
  const quote = {
    id: order.orderId,
    maker_address: safe,
    order_type: 'FOK',
    market: 'cond-' + id,
    side: 'BUY',
    asset_id: '1',
    price: '0.50',
    size_matched: '2',
    status: 'MATCHED',
    associate_trades: ['t1'],
  };
  const trade = {
    ...quote,
    id: 't1',
    size: '2',
    trader_side: 'TAKER',
    taker_order_id: quote.id,
    status: 'MINED',
    transaction_hash: tx,
  };
  const evidence = {
    fee: 0n,
    principal: 1000000n,
    shares: 2000000n,
    debit: 1000000n,
    maker: safe,
    tokenId: 1n,
    orderHash: quote.id,
    status: 'success',
    blockHash: block.hash,
  };
  const fillAbi = parseAbi([
    'event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint8 side, uint256 tokenId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee, bytes32 builder, bytes32 metadata)',
  ]);
  const chain = {
    getChainId: async () => 137,
    getBlock: async () => block,
    getTransactionReceipt: t.mock.fn(async ({ hash }) => {
      assert.equal(hash, tx);
      const { principal, debit, shares, fee, maker, tokenId, orderHash, blockHash, status } =
        evidence;
      const identity = { transactionHash: tx, blockHash, blockNumber: 120n };
      return {
        ...identity,
        status,
        logs:
          status === 'reverted'
            ? []
            : [
                {
                  ...identity,
                  logIndex: 0,
                  address: contracts.exchange,
                  topics: encodeEventTopics({
                    abi: fillAbi,
                    eventName: 'OrderFilled',
                    args: { maker, orderHash, taker: contracts.exchange },
                  }),
                  data: encodeAbiParameters(
                    ['uint8', 'uint256', 'uint256', 'uint256', 'uint256', 'bytes32', 'bytes32'].map(
                      (type) => ({ type })
                    ),
                    [0, tokenId, principal, shares, fee, zeroHash, zeroHash]
                  ),
                },
                {
                  ...identity,
                  logIndex: 1,
                  address: contracts.pUsd,
                  topics: encodeEventTopics({
                    abi: erc20Abi,
                    eventName: 'Transfer',
                    args: { from: safe, to: contracts.exchange },
                  }),
                  data: toHex(debit, { size: 32 }),
                },
              ],
      };
    }),
  };
  const client = {
    getOrder: async (id) => {
      assert.equal(id, quote.id);
      return quote;
    },
    getTrades: async ({ id, maker_address }) => {
      assert.equal(maker_address, safe);
      return [{ ...trade, id }];
    },
  };
  const buy = t.mock.method(market, 'placeMarketOrder', async ({ beforeSubmit }) => {
    await beforeSubmit(quote.id);
    return { ...order, orderTradeIds: ['t1'] };
  });
  market.readOrderOutcome.mock.mockImplementation((r, m) =>
    reconcileBuy(client, r, m, safe, (h, status) => finalizedReceipt(chain, h, status))
  );
  return { quote, trade, evidence, chain, block, buy, client };
}

test('a match is not a loss, even at expiry, and a failed trade releases the exact reservation once', async (t) => {
  const { id, clubId } = await pending(t, 'not-a-loss', ['admin']);
  const { buy, trade, chain } = simulatedExchange(t, id);
  const resolve = t.mock.method(market, 'fetchMarketResolution', async () => ({
    ...win,
    winnerTokenId: '2',
    outcome: 'No',
  }));
  for (const status of ['MATCHED', 'MINED', 'RETRYING']) {
    trade.status = status;
    assert.equal(await poll(), 0);
    await db.predictionRound.update({ where: { id }, data: { marketEndAt: new Date(0) } });
    const current = await read(id);
    assert.equal(current.status, 'PENDING');
    assert.equal(current.members[0].pnlAmount, '0');
    assert.deepEqual(current.members[0].orderTradeIds, ['t1']);
    assert.deepEqual(await buyReservations(db, clubId, ['admin']), [
      { userId: 'admin', amount: '-1000000' },
    ]);
  }
  assert.equal(resolve.mock.callCount(), 0);
  assert.equal(chain.getTransactionReceipt.mock.callCount(), 0);
  trade.status = 'TRADE_STATUS_FAILED';
  trade.transaction_hash = '';
  assert.equal(await poll(), 0);
  assert.equal(await poll(), 0);
  assert.equal((await read(id)).status, 'CANCELLED');
  assert.deepEqual(
    (await entries(id, 'ADJUSTMENT')).map((e) => e.amount),
    ['1000000']
  );
  assert.deepEqual(await buyReservations(db, clubId, ['admin']), []);
  assert.equal(buy.mock.callCount(), 1);
});

test('a forged, incomplete or non-final fill cannot release money or authorize another buy', async (t) => {
  const { id, clubId } = await pending(t, 'evidence', ['admin']);
  const { quote, buy, trade, evidence, chain, block } = simulatedExchange(t, id);
  trade.status = 'CONFIRMED';
  for (const [target, changes] of [
    [quote, { associate_trades: ['different'] }],
    [trade, { taker_order_id: hash(666) }],
    [trade, { maker_address: addr(22) }],
    [block, { number: 119n }],
    [chain, { getChainId: async () => 1 }],
    [evidence, { blockHash: hash(12) }],
    [quote, { size_matched: '3' }],
    [trade, { size: '1.9999999' }],
    [evidence, { shares: 1000000n }],
    [evidence, { maker: addr(21) }],
    [evidence, { tokenId: 2n }],
    [evidence, { orderHash: hash(123) }],
    [evidence, { debit: 999999n }],
    [evidence, { fee: 1n, debit: 1000001n }],
    [evidence, { status: 'reverted' }],
  ]) {
    const original = { ...target };
    Object.assign(target, changes);
    assert.equal(await poll(), 1, Object.keys(changes)[0]);
    Object.assign(target, original);
    assert.equal((await read(id)).members[0].filledShares, null);
    assert.equal((await buyReservations(db, clubId, ['admin'])).length, 1);
  }
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
  assert.equal(buy.mock.callCount(), 1);
});

test('finalized 1.009999 budget books 1 cost, returns 0.009999 and realizes +1 on 2 shares', async (t) => {
  const { id, clubId } = await pending(t, 'rounding', ['admin']);
  await db.predictionRound.update({
    where: { id },
    data: {
      stakeTotal: '1009999',
      members: { updateMany: { where: {}, data: { commitAmount: '1009999' } } },
      ledgerEntries: { updateMany: { where: { type: 'COMMIT' }, data: { amount: '-1009999' } } },
    },
  });
  const { buy, trade } = simulatedExchange(t, id);
  trade.status = 'CONFIRMED';
  const resolution = t.mock.method(market, 'fetchMarketResolution', async () => ({
    isResolved: false,
  }));
  assert.equal(await poll(), 0);
  const current = await read(id);
  assert.equal(current.status, 'COMMITTED');
  assert.equal(current.stakeTotal, '1000000');
  assert.equal(current.members[0].filledShares, '2000000');
  assert.equal(current.members[0].commitAmount, '1000000');
  assert.deepEqual(await buyReservations(db, clubId, ['admin']), []);
  resolution.mock.mockImplementation(async () => win);
  t.mock.method(market, 'redeemWinningPosition', async () => ({
    asset: 'pUSD',
    payoutAmount: '2000000',
    redemptionTxHash: hash(900),
    redeemedAt: new Date(),
  }));
  assert.equal(await poll(), 0);
  assert.equal(await poll(), 0);
  assert.equal((await read(id)).members[0].pnlAmount, '1000000');
  assert.deepEqual(
    (await entries(id, 'COMMIT')).map((e) => e.amount),
    ['-1009999']
  );
  assert.deepEqual(
    (await entries(id, 'ADJUSTMENT')).map((e) => e.amount),
    ['9999']
  );
  assert.deepEqual(
    (await entries(id, 'PAYOUT')).map((e) => e.amount),
    ['2000000']
  );
  assert.equal(buy.mock.callCount(), 1);
});

test('fee-inclusive debit and confirmed quantity count once for multiple trades in one receipt', async (t) => {
  const { id } = await pending(t, 'fees', ['admin']);
  await db.predictionRound.update({
    where: { id },
    data: {
      stakeTotal: '10000000',
      members: { updateMany: { where: {}, data: { commitAmount: '10000000' } } },
      ledgerEntries: { updateMany: { where: { type: 'COMMIT' }, data: { amount: '-10000000' } } },
    },
  });
  const { quote, trade, evidence, chain } = simulatedExchange(t, id);
  quote.associate_trades = ['t1', 't2', 't1'];
  quote.size_matched = '19.5';
  trade.size = '9.75';
  trade.status = 'TRADE_STATUS_CONFIRMED';
  Object.assign(evidence, {
    principal: 9750000n,
    fee: 243750n,
    shares: 19500000n,
    debit: 9993750n,
  });
  t.mock.method(market, 'fetchMarketResolution', async () => ({ isResolved: false }));
  assert.equal(await poll(), 0);
  const [m] = (await read(id)).members;
  assert.equal(m.commitAmount, '9993750');
  assert.equal(m.filledShares, '19500000');
  assert.deepEqual(m.orderTradeIds, ['t1', 't2']);
  assert.equal(chain.getTransactionReceipt.mock.callCount(), 1);
  assert.deepEqual(
    (await entries(id, 'ADJUSTMENT')).map((e) => e.amount),
    ['6250']
  );
});

test('a timed-out POST and repeated null order lookups preserve one buy until its fill arrives', async (t) => {
  const { id, clubId } = await pending(t, 'missing-order', ['admin']);
  const { buy, client, trade, chain } = simulatedExchange(t, id);
  const errors = t.mock.method(console, 'error', () => {});
  t.mock.method(market, 'fetchMarketResolution', async () => ({ isResolved: false }));
  buy.mock.mockImplementation(async ({ beforeSubmit }) => {
    await beforeSubmit(order.orderId);
    throw Error('POST timed out');
  });
  assert.equal(await poll(), 1);

  const lookup = t.mock.method(client, 'getOrder', async (digest) => {
    assert.equal(digest, order.orderId);
    return null; // HTTP 200 with a JSON null body.
  });
  for (let i = 0; i < 2; i++) {
    assert.equal(await poll(), 1);
    assert.match(errors.mock.calls.at(-1).arguments.at(-1), /CLOB order lookup returned no record/);
    const current = await read(id);
    assert.equal(current.status, 'PENDING');
    assert.equal(current.members[0].orderStatus, 'SUBMITTING');
    assert.equal(current.members[0].orderId, null);
    assert.equal(current.members[0].orderDigest, order.orderId);
    assert.deepEqual(await buyReservations(db, clubId, ['admin']), [
      { userId: 'admin', amount: '-1000000' },
    ]);
    assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
    assert.equal(buy.mock.callCount(), 1);
  }
  assert.equal(lookup.mock.callCount(), 2);
  lookup.mock.restore();
  trade.status = 'CONFIRMED';
  assert.equal(await poll(), 0);
  assert.equal(await poll(), 0);
  const recovered = await read(id);
  assert.equal(recovered.status, 'COMMITTED');
  assert.equal(recovered.members[0].orderId, order.orderId);
  assert.equal(recovered.members[0].orderStatus, 'CONFIRMED');
  assert.equal(recovered.members[0].filledShares, '2000000');
  assert.deepEqual(recovered.members[0].orderTxHashes, [trade.transaction_hash]);
  assert.equal(chain.getTransactionReceipt.mock.callCount(), 1);
  assert.equal(buy.mock.callCount(), 1);
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
});

test('settlement-only recovers a lost POST by signed hash without signing for untouched members', async (t) => {
  const { id } = await pending(t, 'lost-response');

  const { trade, buy } = simulatedExchange(t, id);
  buy.mock.mockImplementation(async ({ beforeSubmit }) => {
    await beforeSubmit(order.orderId);
    throw Error('lost POST response');
  });

  assert.equal(await poll(), 1);
  const unsubmitted = await round('never-submitted', 'PENDING');
  const [first] = (await read(id)).members;
  assert.equal(first.orderId, null);
  assert.equal(first.orderDigest, order.orderId);
  trade.status = 'CONFIRMED';
  t.mock.method(market, 'fetchMarketResolution', async () => ({ isResolved: false }));
  const geo = global.fetch.mock.callCount();
  assert.equal(await runOnce('settlement-only', 50), 0);
  assert.equal(await runOnce('settlement-only', 50), 0);
  assert.equal(global.fetch.mock.callCount(), geo);
  assert.equal(buy.mock.callCount(), 1);
  const current = await read(id);
  assert.equal(current.status, 'COMMITTED');
  assert.equal(current.members[0].orderId, order.orderId);
  assert.equal(current.members[1].orderStatus, 'RELEASED');
  assert.deepEqual(
    (await entries(id, 'ADJUSTMENT')).map((e) => e.userId),
    ['member']
  );
  assert.equal((await read(unsubmitted.id)).status, 'PENDING');
});

test('upgrading a premature COMMITTED pUSD match keeps the hold and prevents loss settlement', async (t) => {
  const { id, clubId } = await pending(t, 'upgrade', ['admin']);
  const { buy, trade } = simulatedExchange(t, id);
  await db.predictionRound.update({
    where: { id },
    data: {
      status: 'COMMITTED',
      members: {
        updateMany: { where: {}, data: { orderStatus: 'matched', orderId: order.orderId } },
      },
    },
  });
  const resolution = t.mock.method(market, 'fetchMarketResolution', async () => ({
    isResolved: false,
  }));
  assert.equal(await runOnce('settlement-only', 50), 0);
  assert.equal(resolution.mock.callCount(), 0);
  assert.equal((await buyReservations(db, clubId, ['admin'])).length, 1);
  trade.status = 'CONFIRMED';
  assert.equal(await runOnce('settlement-only', 50), 0);
  assert.equal(resolution.mock.callCount(), 1);
  assert.equal((await read(id)).members[0].filledShares, '2000000');
  assert.deepEqual(await buyReservations(db, clubId, ['admin']), []);
  assert.equal(buy.mock.callCount(), 0);
});

test('claiming a buy rechecks current admin authority, wallet status and reservation identity', async (t) => {
  const { id } = await pending(t, 'authority', ['admin']);
  const r = await read(id);
  const [m] = await worker.getRoundMembers(id);
  const submit = () => claimOrder(r, m, order.orderId);
  const where = { id: m.clubWallet.id };
  await db.clubWallet.update({ where, data: { isDisabled: true } });
  await assert.rejects(submit, { code: 'P2025' });
  await db.clubWallet.update({ where, data: { isDisabled: false } });
  await db.predictionRound.update({ where: { id }, data: { createdByUserId: 'member' } });
  await assert.rejects(submit, { code: 'P2025' });
  await db.predictionRound.update({ where: { id }, data: { createdByUserId: 'admin' } });
  const [entry] = await entries(id, 'COMMIT');
  for (const invalid of [
    { safeAddress: addr(99) },
    { clubWalletId: null },
    { amount: '-999999' },
  ]) {
    await db.ledgerEntry.update({
      where: { id: entry.id },
      data: {
        safeAddress: entry.safeAddress,
        clubWalletId: entry.clubWalletId,
        amount: entry.amount,
        ...invalid,
      },
    });
    await assert.rejects(submit, /reservation/i);
  }
  assert.equal((await read(id)).members[0].orderDigest, null);
});

test('concurrent submissions and confirmations can claim the order and adjust a budget only once', async (t) => {
  const { id } = await pending(t, 'buy-race', ['admin']);
  const r = await read(id);
  const [m] = await worker.getRoundMembers(id);
  const submit = () => claimOrder(r, m, order.orderId);
  const claims = await Promise.allSettled([submit(), submit()]);
  assert.equal(claims.filter((result) => result.status === 'fulfilled').length, 1);
  await assert.rejects(worker.updateMemberOrder(m.id, { ...order, orderId: hash(543) }), {
    code: 'P2025',
  });
  await worker.updateMemberOrder(m.id, order);
  const [submitted] = await worker.getRoundMembers(id);
  const apply = () => recordTrade(r, submitted, { ...confirmed(submitted), cost: 990000n });
  const updates = await Promise.allSettled([apply(), apply()]);
  assert.equal(updates.filter((result) => result.status === 'fulfilled').length, 1);
  assert.deepEqual(
    (await entries(id, 'ADJUSTMENT')).map((e) => e.amount),
    ['10000']
  );
  assert.equal((await read(id)).stakeTotal, '990000');
});

test('a failed trade with a transaction hash needs a canonical finalized revert', async (t) => {
  const { id } = await pending(t, 'reverted', ['admin']);
  const { buy, trade, block, evidence } = simulatedExchange(t, id);
  trade.status = 'FAILED';
  assert.equal(await poll(), 1);
  evidence.status = 'reverted';
  block.number = 119n;
  assert.equal(await poll(), 1);
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
  block.number = 120n;
  assert.equal(await poll(), 0);
  assert.equal((await read(id)).status, 'CANCELLED');
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 1);
  assert.equal(buy.mock.callCount(), 1);
});

test('a crash after reversing a failed trade cannot start the next member buy', async (t) => {
  const r = await pending(t, 'failed-restart');
  await claim(r.id, 'admin', order.orderId);
  const [submitted, next] = await worker.getRoundMembers(r.id);
  await recordTrade(r, submitted, { status: 'failed', orderId: order.orderId, ids: ['failed'] });
  await assert.rejects(claimOrder(r, next, hash(++number)), { code: 'P2025' });
  const buys = t.mock.method(market, 'placeMarketOrder', async () =>
    assert.fail('must not buy after failure')
  );
  assert.equal(await poll(), 0);
  assert.equal(buys.mock.callCount(), 0);
  assert.equal((await read(r.id)).status, 'CANCELLED');
  assert.deepEqual((await entries(r.id, 'ADJUSTMENT')).map((e) => e.userId).sort(), [
    'admin',
    'member',
  ]);
});

test('a pending wallet disable is observed before the worker can claim a signed order', async (t) => {
  const r = await pending(t, 'disable-race', ['admin']);
  const [member] = await worker.getRoundMembers(r.id);
  const where = { id: member.clubWallet.id };
  let result;
  try {
    await db.$transaction(async (tx) => {
      await tx.clubWallet.update({ where, data: { isDisabled: true } });
      result = Promise.allSettled([claimOrder(r, member, order.orderId)]);
      // Wait for the claim to actually contend with this transaction, rather
      // than relying on a fixed delay or on connection startup speed.
      for (let i = 0; i < 100; i++) {
        const [blocked] = await tx.$queryRaw`SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
        if (blocked) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail('Expected the claim to wait for the wallet update');
    });
    const [claimResult] = await result;
    assert.equal(claimResult.status, 'rejected');
    assert.equal(claimResult.reason.code, 'P2025');
    assert.equal((await read(r.id)).members[0].orderDigest, null);
  } finally {
    await db.clubWallet.update({ where, data: { isDisabled: false } });
  }
});
