'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { db, worker, round, entries, hash, addr } = require('./fixtures.cjs');
const { repairHistoricalRound } = require('../../apps/chainworker/src/historical-repair');
const {
  PolymarketController: market,
} = require('../../apps/chainworker/src/controllers/PolymarketController');

test('independent worker queues handle ties, disappearing cursor rows and new arrivals', async () => {
  const queues = [
    ['PENDING', worker.listRoundsToExecute],
    ['COMMITTED', worker.listRoundsToResolve],
    ['RESOLVED', worker.listRoundsToRedeem],
  ];
  const time = new Date('2020-01-01T00:00:00Z');
  const ids = async (list) => (await list(2)).map((r) => r.id);
  for (const [status, list] of queues) {
    for (const suffix of ['c', 'b', 'a']) await round(status + suffix, status, { time });
    assert.deepEqual(await ids(list), [status + 'a', status + 'b']);
  }
  for (const [status, list] of queues) {
    await db.predictionRound.update({ where: { id: status + 'b' }, data: { status: 'CANCELLED' } });
    await round(status + 'd', status);
    const rest = status === 'PENDING' ? [status + 'c', 'private-round'] : [status + 'c'];
    assert.deepEqual(await ids(list), rest);
    assert.deepEqual(await ids(list), [status + 'a', status + 'c']);
    assert.ok((await ids(list)).includes(status + 'd'));
  }
});

function mockWinningPosition(t, redeem) {
  t.mock.method(market, 'fetchMarketResolutionDetails', async () => ({
    isResolved: true,
    winnerTokenId: '1',
    outcome: 'Yes',
    resolvedAt: new Date(),
    tokens: [
      { tokenId: '1', outcome: 'Yes', winner: true },
      { tokenId: '2', outcome: 'No', winner: false },
    ],
  }));
  t.mock.method(market, 'redeemWinningPosition', redeem);
  return t.mock.method(market, 'getWinningPositionBalance', async () => 1500000n);
}
const receipt = (n) => ({
  asset: 'pUSD',
  payoutAmount: '1500000',
  redemptionTxHash: hash(n),
  redeemedAt: new Date(),
});

test('historical repair resumes partial receipts, preserving old payouts until all wallets succeed', async (t) => {
  const r = await round('legacy-win', 'SETTLED', {
    userIds: ['admin', 'member'],
    paid: '1234',
    asset: 'USDC.e',
  });
  for (const [i, userId] of ['admin', 'member'].entries()) {
    await db.ledgerEntry.create({
      data: {
        clubId: r.clubId,
        userId,
        predictionRoundId: r.id,
        safeAddress: addr(20 + i),
        type: 'PAYOUT',
        asset: 'USDC.e',
        amount: '1234',
      },
    });
  }
  const calls = [];
  const balances = mockWinningPosition(t, async ({ member }) => {
    calls.push(member.userId);
    if (calls.length === 2) throw Error('wallet unavailable');
    return receipt(member.userId === 'admin' ? 10 : 11);
  });
  assert.equal((await repairHistoricalRound(r)).status, 'eligible');
  assert.deepEqual(calls, []);
  await assert.rejects(repairHistoricalRound(r, false), /wallet unavailable/);
  const [first, second] = await worker.getRoundMembers(r.id);
  assert.equal(first.redemptionTxHash, hash(10));
  assert.equal(first.payoutAmount, '1234');
  assert.deepEqual(first.settledAt, r.settledAt);
  assert.equal(second.redemptionTxHash, null);
  const old = await entries(r.id, 'PAYOUT');
  assert.equal(old.length, 2);
  assert.ok(old.every((p) => p.asset === 'USDC.e' && p.amount === '1234'));

  balances.mock.mockImplementation(async ({ member }) =>
    member.userId === 'admin' ? 0n : 1500000n
  );
  const refreshed = await db.predictionRound.findUniqueOrThrow({ where: { id: r.id } });
  assert.equal((await repairHistoricalRound(refreshed, false)).status, 'repaired');
  assert.deepEqual(calls, ['admin', 'member', 'member']);
  const credits = await entries(r.id, 'PAYOUT');
  assert.deepEqual(credits.map((p) => p.txHash).sort(), [hash(10), hash(11)]);
  assert.ok(credits.every((p) => p.asset === 'pUSD' && p.amount === '1500000'));
  const members = await worker.getRoundMembers(r.id);
  assert.ok(members.every((m) => m.redemptionError === null && m.pnlAmount === '500000'));
  assert.deepEqual(members[0].settledAt, first.settledAt);
  assert.equal((await repairHistoricalRound(r, false)).status, 'skipped');
  assert.deepEqual(calls, ['admin', 'member', 'member']);
});

test('historical repair skips an old receipt and a zero balance without a checkpoint', async (t) => {
  const r = await round('completed', 'SETTLED', { asset: 'USDC.e' });
  const balance = mockWinningPosition(t, async () => assert.fail('never submit'));
  await db.predictionRoundMember.update({
    where: { id: r.id + '-admin' },
    data: { redemptionTxHash: hash(20), redeemedAt: new Date(), redeemedAmount: '9' },
  });
  assert.equal((await repairHistoricalRound(r, false)).status, 'skipped');
  assert.equal(balance.mock.callCount(), 0);
  balance.mock.mockImplementation(async () => 0n);
  const empty = await round('empty', 'SETTLED');
  assert.equal((await repairHistoricalRound(empty, false)).status, 'skipped');
  assert.equal((await entries(empty.id, 'PAYOUT')).length, 0);
});

test('repair after all receipts were saved rejects duplicate hashes without changing payouts', async (t) => {
  const r = await round('duplicate', 'SETTLED', { userIds: ['admin', 'member'] });
  mockWinningPosition(t, async () => assert.fail('checkpoint must be reused'));
  for (const m of await worker.getRoundMembers(r.id)) {
    await worker.saveRepairRedemption(m.id, receipt(30));
  }
  await assert.rejects(repairHistoricalRound(r, false), /receipt already assigned/);
  assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
});

test('RESOLVED rounds share the live checkpoint path with historical repair', async (t) => {
  const r = await round('live', 'RESOLVED', { userIds: ['admin', 'member'] });
  await worker.saveRedemption('live-admin', receipt(40));
  mockWinningPosition(t, async ({ member }) => {
    assert.equal(member.userId, 'member');
    return receipt(41);
  });
  assert.equal((await repairHistoricalRound(r, false)).status, 'repaired');
  const payouts = await entries(r.id, 'PAYOUT');
  assert.deepEqual(payouts.map((p) => p.txHash).sort(), [hash(40), hash(41)]);
});
