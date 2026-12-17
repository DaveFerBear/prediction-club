'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { db, worker, round, entries, hash, addr } = require('./fixtures.cjs');
const { encodeAbiParameters, encodeEventTopics, erc1155Abi, erc20Abi, toHex } = require('viem');
const { POLYMARKET_CONTRACTS: tokens } = require('@prediction-club/shared/polymarket-contracts');
const { RelayClient } = require('@polymarket/builder-relayer-client');
Object.assign(process.env, {
  POLYMARKET_RELAYER_URL: 'https://relay.invalid',
  POLY_BUILDER_API_KEY: 'fixture',
  POLY_BUILDER_SECRET: 'fixture',
  POLY_BUILDER_PASSPHRASE: 'fixture',
});
const {
  PolymarketController: market,
} = require('../../apps/chainworker/src/controllers/PolymarketController');
const { repairHistoricalRound: repair } = require('../../apps/chainworker/src/historical-repair');
const { runOnce } = require('../../apps/chainworker/src/poll');

const safe = addr(20);
const payout = 1500000n;
const resolution = {
  isResolved: true,
  outcome: 'Yes',
  winnerTokenId: '1',
  resolvedAt: new Date(),
  negRisk: false,
  tokens: [
    { tokenId: '1', outcome: 'Yes', winner: true },
    { tokenId: '2', outcome: 'No', winner: false },
  ],
};

async function fixture(t, n, status = 'RESOLVED') {
  const { id } = await round('attempt-' + n, status);
  const r = await db.predictionRound.update({ where: { id }, data: { conditionId: hash(n) } });
  const txHash = hash(100 + n);
  const member = async () => (await worker.getRoundMembers(r.id))[0];
  const state = { sent: 0, tokenId: 1n, safe, payout, relay: [] };
  t.mock.method(market, 'fetchMarketResolutionDetails', async () => resolution);
  t.mock.method(RelayClient.prototype, 'execute', async ([call], metadata) => {
    state.sent++;
    const tx = {
      ...call,
      metadata,
      proxyAddress: safe,
      transactionID: 'relay-' + n,
      transactionHash: txHash,
      state: 'STATE_MINED',
    };
    state.relay.push(tx);
    if (state.lostResponse) throw new Error('lost response');
    return { transactionID: tx.transactionID, wait: async () => tx };
  });
  t.mock.method(RelayClient.prototype, 'getTransaction', async (id) => {
    if (state.unavailable) throw new Error('relay status unavailable');
    return state.relay.filter((tx) => tx.transactionID === id);
  });
  t.mock.method(RelayClient.prototype, 'getTransactions', async () => state.relay);
  t.mock.method(global, 'fetch', async (url, init) => {
    assert.equal(new URL(url).origin, 'https://rpc.invalid');
    const { method, id, params } = JSON.parse(init.body);
    let result;
    if (method === 'eth_call') {
      // Approval and balance on the first submission. The tokens are consumed after submission.
      result = toHex(params[0].data.startsWith('0x00fdd58e') ? (state.sent ? 0n : payout) : 1n, {
        size: 32,
      });
    } else {
      assert.equal(method, 'eth_getTransactionReceipt');
      assert.equal(params[0], txHash);
      const transfer = {
        from: state.safe,
        to: tokens.collateralAdapter,
        operator: tokens.collateralAdapter,
      };
      result = {
        blockNumber: '0x1',
        status: '0x1',
        transactionHash: txHash,
        type: '0x2',
        logs: [
          {
            address: tokens.ctf,
            removed: false,
            transactionHash: txHash,
            topics: encodeEventTopics({
              abi: erc1155Abi,
              eventName: 'TransferSingle',
              args: transfer,
            }),
            data: encodeAbiParameters(
              [{ type: 'uint256' }, { type: 'uint256' }],
              [state.tokenId, payout]
            ),
          },
          {
            address: tokens.pUsd,
            removed: false,
            transactionHash: txHash,
            topics: encodeEventTopics({
              abi: erc20Abi,
              eventName: 'Transfer',
              args: { from: tokens.collateralAdapter, to: safe },
            }),
            data: toHex(state.payout, { size: 32 }),
          },
        ],
      };
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const redeem = async (m) =>
    market.redeemWinningPosition({ round: r, member: m ?? (await member()), resolution });
  return { r, member, state, txHash, redeem };
}

test('a recent withdrawal defers a fresh redemption without claiming or resubmitting it', async (t) => {
  const { member, state, redeem, r } = await fixture(t, 7);
  const { clubWallet } = await member();
  const where = { id: hash(777) };
  await db.withdrawal.create({
    data: {
      ...where,
      clubWalletId: clubWallet.id,
      safeAddress: safe,
      destination: addr(444),
      asset: 'USDC.e',
      amount: '200',
      nonce: '1',
      fromBlock: 1n,
    },
  });
  await assert.rejects(redeem(), /recent Safe transaction/);
  assert.equal((await member()).redemptionAttempt, null);
  assert.equal(state.sent, 0);
  // A stale broadcast must not block an unrelated payout indefinitely.
  await db.withdrawal.update({ where, data: { submittedAt: new Date(Date.now() - 360000) } });
  assert.equal((await repair(r, false)).status, 'repaired');
  assert.equal(state.sent, 1);
  await db.withdrawal.update({ where, data: { status: 'FAILED' } });
});

test('worker resumes a known relay ID after an outage and settles exactly once', async (t) => {
  const { r, member, state } = await fixture(t, 6);
  state.unavailable = true;
  assert.equal(await runOnce('settlement-only', 25), 1);
  assert.equal((await member()).redemptionAttempt.relayId, 'relay-6');
  state.unavailable = false;
  const [tx] = state.relay;
  state.relay = [{ ...tx, data: '0xdead' }];
  assert.equal(await runOnce('settlement-only', 25), 1);
  assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
  state.relay = [tx];
  assert.equal(await runOnce('settlement-only', 25), 0);
  assert.equal(await runOnce('settlement-only', 25), 0);
  assert.equal((await entries(r.id, 'PAYOUT')).length, 1);
  assert.equal((await member()).redemptionAttempt, null);
  assert.equal(state.sent, 1);
});

for (const status of ['RESOLVED', 'SETTLED']) {
  test(status + ' resumes after receipt verification but before database save', async (t) => {
    const { r, member, state, txHash, redeem } = await fixture(
      t,
      status === 'RESOLVED' ? 1 : 2,
      status
    );
    const paid = await redeem();
    assert.equal(paid.redemptionTxHash, txHash);
    assert.equal((await member()).redemptionTxHash, null);
    assert.ok((await member()).redemptionAttempt);
    // Simulate a fresh process with zero remaining shares and no relayer history.
    state.relay = [];
    assert.equal((await repair(r)).status, 'eligible');
    assert.equal((await repair(r, false)).status, 'repaired');
    assert.equal(state.sent, 1);
    const saved = await member();
    assert.equal(saved.redemptionAttempt, null);
    assert.equal(saved.redemptionTxHash, txHash);
    assert.equal(saved.redeemedAmount, String(payout));
    const payouts = await entries(r.id, 'PAYOUT');
    assert.equal(payouts.length, 1);
    assert.equal(payouts[0].txHash, txHash);
  });
}

test('an ambiguous POST blocks all retries until relay identity can be proven', async (t) => {
  const { r, state, redeem } = await fixture(t, 3);
  state.lostResponse = true;
  await assert.rejects(redeem(), /lost response/);
  const [tx] = state.relay;
  state.relay = [];
  await assert.rejects(redeem(), /ambiguous/i);
  state.relay = [tx, tx];
  await assert.rejects(redeem(), /ambiguous/i);
  state.relay = [{ ...tx, metadata: 'other' }, tx];
  assert.equal((await repair(r, false)).status, 'repaired');
  assert.equal(state.sent, 1);
});

test('wrong token, Safe or amount cannot recover a payout', async (t) => {
  const { state, r, redeem } = await fixture(t, 4);
  state.tokenId = 2n;
  await assert.rejects(redeem(), /position/);
  state.tokenId = 1n;
  state.safe = addr(2);
  await assert.rejects(redeem(), /position/);
  state.safe = safe;
  state.payout = 100n;
  await assert.rejects(redeem(), /pUSD/);
  assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
  state.payout = payout;
  assert.equal((await repair(r, false)).status, 'repaired');
  assert.equal(state.sent, 1);
});

test('concurrent redemption attempts relay once and legacy closed rounds never relay', async (t) => {
  const { state, r, redeem, member } = await fixture(t, 5);
  const m = await member();
  const results = await Promise.allSettled([redeem(m), redeem(m)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled' && r.value).length, 1);
  assert.equal(state.sent, 1);
  const closed = await db.predictionRound.update({
    where: { id: r.id },
    data: { settledAt: new Date() },
  });
  assert.equal((await repair(closed, false)).status, 'skipped');
  assert.equal(state.sent, 1);
  assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
});
