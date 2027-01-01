'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { afterSeed, db, worker, round, entries, hash, addr, ctx } = require('./fixtures.cjs');
const {
  encodeAbiParameters,
  encodeEventTopics,
  erc1155Abi,
  erc20Abi,
  toHex,
  toEventSelector,
  toFunctionSelector,
  zeroAddress,
} = require('viem');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { deriveSafe } = require('@polymarket/builder-relayer-client/dist/builder/derive');
const { getContractConfig } = require('@polymarket/builder-relayer-client/dist/config');
const { ViemSigner } = require('@polymarket/builder-abstract-signer/dist/viem');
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

const owner = privateKeyToAccount(generatePrivateKey());
const safe = deriveSafe(
  owner.address,
  getContractConfig(137).SafeContracts.SafeFactory
).toLowerCase();
afterSeed(async () => {
  await db.clubWallet.update({
    where: { userId_clubId: { userId: 'admin', clubId: ctx.params.slug } },
    data: { turnkeyWalletAddress: owner.address, polymarketSafeAddress: safe },
  });
});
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
  await db.ledgerEntry.updateMany({
    where: { predictionRoundId: id },
    data: { safeAddress: safe },
  });
  const r = await db.predictionRound.update({ where: { id }, data: { conditionId: hash(n) } });
  const txHash = hash(100 + n);
  const member = async () => (await worker.getRoundMembers(r.id))[0];
  const state = {
    sent: 0,
    signatures: 0,
    tokenId: 1n,
    safe,
    payout,
    relay: [],
    finalized: 2,
    chain: 137,
    blockHash: hash(88),
    winner: 1n,
    gasPayment: 0,
    safeHash: null,
  };
  t.mock.method(market, 'fetchMarketResolutionDetails', async () => resolution);
  t.mock.method(ViemSigner.prototype, 'signMessage', async (digest) => {
    state.signatures++;
    if (state.signingUnavailable) throw new Error('Signer unavailable');
    state.safeHash = digest;
    return owner.signMessage({ message: { raw: digest } });
  });
  t.mock.method(RelayClient.prototype, 'getTransaction', async function (id) {
    assert.equal(this.httpClient.instance.defaults.maxRedirects, 0);
    assert.equal(this.httpClient.instance.defaults.timeout, 8000);
    if (state.unavailable) throw new Error('relay status unavailable');
    return state.relay.filter((tx) => tx.transactionID === id);
  });
  t.mock.method(RelayClient.prototype, 'getTransactions', async () => state.relay);
  t.mock.method(global, 'fetch', async (url, init) => {
    if (String(url) === 'https://relay.invalid/submit') {
      const body = JSON.parse(init.body);
      assert.equal(init.redirect, 'error');
      assert.equal(init.method, 'POST');
      assert.equal(body.proxyWallet, safe);
      assert.equal(body.to, tokens.collateralAdapter);
      assert.equal(body.nonce, '7');
      assert.deepEqual(body.signatureParams, {
        gasPrice: '0',
        operation: '0',
        safeTxnGas: '0',
        baseGas: '0',
        gasToken: zeroAddress,
        refundReceiver: zeroAddress,
      });
      assert.equal((await member()).redemptionAttempt.safeHash, state.safeHash);
      state.sent++;
      const tx = {
        to: body.to,
        data: body.data,
        metadata: body.metadata,
        proxyAddress: safe,
        transactionID: 'relay-' + n,
        transactionHash: txHash,
        state: 'STATE_MINED',
      };
      state.relay.push(tx);
      if (state.lostResponse) throw new Error('lost response');
      return Response.json({ transactionID: tx.transactionID });
    }
    assert.equal(new URL(url).origin, 'https://rpc.invalid');
    const { method, id, params } = JSON.parse(init.body);
    let result;
    if (method === 'eth_chainId') result = toHex(state.chain);
    else if (method === 'eth_getBlockByNumber') {
      result =
        params[0] === 'finalized'
          ? { number: toHex(state.finalized), hash: hash(99), transactions: [] }
          : { number: '0x1', hash: state.blockHash, transactions: [] };
    } else if (method === 'eth_call') {
      // Approval and balance on the first submission. The tokens are consumed after submission.
      const data = params[0].data;
      if (data.startsWith('0x00fdd58e')) result = state.sent ? hash(0) : hash(payout);
      else if (data.startsWith(toFunctionSelector('getOutcomeSlotCount(bytes32)')))
        result = hash(2);
      else if (data.startsWith(toFunctionSelector('isApprovedForAll(address,address)')))
        result = hash(state.approvalMissing ? 0 : 1);
      else if (
        data.startsWith(toFunctionSelector('redeemPositions(address,bytes32,bytes32,uint256[])'))
      ) {
        assert.equal(params[0].from, safe);
        assert.equal(params[0].to.toLowerCase(), tokens.collateralAdapter.toLowerCase());
        if (state.simulationFails)
          return Response.json({
            jsonrpc: '2.0',
            id,
            error: { code: 3, message: 'execution reverted' },
          });
        result = '0x';
      } else if (data.startsWith(toFunctionSelector('payoutNumerators(bytes32,uint256)')))
        result = data.endsWith(hash(0).slice(2)) ? hash(1) : hash(0);
      else if (data.startsWith(toFunctionSelector('getPositionId(address,bytes32)')))
        result = hash(state.winner);
      else if (data.startsWith(toFunctionSelector('nonce()'))) result = hash(7);
      else if (data.startsWith(toFunctionSelector('getOwners()')))
        result = encodeAbiParameters([{ type: 'address[]' }], [[state.owner ?? owner.address]]);
      else if (data.startsWith(toFunctionSelector('getThreshold()')))
        result = hash(state.threshold ?? 1);
      else result = hash(1);
    } else {
      assert.equal(method, 'eth_getTransactionReceipt');
      assert.equal(params[0], txHash);
      const transfer = {
        from: state.safe,
        to: tokens.collateralAdapter,
        operator: state.operator ?? tokens.collateralAdapter,
      };
      const common = {
        transactionHash: txHash,
        blockNumber: '0x1',
        blockHash: hash(88),
        removed: false,
      };
      result = {
        ...common,
        status: '0x1',
        transactionHash: txHash,
        type: '0x2',
        logs: [
          {
            ...common,
            logIndex: '0x0',
            address: tokens.ctf,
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
            ...common,
            logIndex: '0x1',
            address: tokens.pUsd,
            topics: encodeEventTopics({
              abi: erc20Abi,
              eventName: 'Transfer',
              args: { from: state.payer ?? tokens.collateralAdapter, to: safe },
            }),
            data: toHex(state.payout, { size: 32 }),
          },
          {
            ...common,
            address: safe,
            logIndex: '0x2',
            topics: [toEventSelector('ExecutionSuccess(bytes32,uint256)')],
            data: state.safeHash + hash(state.gasPayment).slice(2),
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
  await assert.rejects(repair(r, false), /does not match expected redemption/);
  state.relay = [{ ...tx, transactionID: 'other', metadata: 'other' }, tx];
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
  state.operator = addr(3);
  await assert.rejects(redeem(), /operator/);
  state.operator = tokens.collateralAdapter;
  state.payer = safe;
  await assert.rejects(redeem(), /debit/);
  state.payer = tokens.collateralAdapter;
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
  // Remove the simulated legacy timestamp and finish this Safe's pending attempt.
  await db.predictionRound.update({ where: { id: r.id }, data: { settledAt: null } });
  assert.equal((await repair(r, false)).status, 'repaired');
  assert.equal(state.sent, 1);
});

test('a pre-submit signing failure leaves no attempt, then one successful retry', async (t) => {
  const { member, state, r, redeem } = await fixture(t, 12);
  state.signingUnavailable = true;
  await assert.rejects(redeem(), /Signer unavailable/);
  assert.equal(state.sent, 0);
  assert.equal((await member()).redemptionAttempt, null);
  state.signingUnavailable = false;
  assert.equal((await repair(r, false)).status, 'repaired');
  assert.equal(state.sent, 1);
  assert.equal(state.signatures, 2);
});

test('a receipt must be canonical and finalized on Polygon before any credit', async (t) => {
  const { state, r, member } = await fixture(t, 13);
  const check = async () => {
    assert.equal(await runOnce('settlement-only', 25), 1);
    assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
    assert.equal((await member()).settledAt, null);
    assert.equal(state.sent, 1);
  };
  state.finalized = 0;
  await check();
  state.finalized = 2;
  state.chain = 1;
  await check();
  state.chain = 137;
  state.blockHash = hash(99);
  await check();
  state.blockHash = hash(88);
  const original = state.safeHash;
  state.safeHash = hash(14);
  await check();
  state.safeHash = original;
  state.gasPayment = 123;
  await check();
  state.gasPayment = 0;
  assert.equal(await runOnce('settlement-only', 25), 0);
  assert.equal((await entries(r.id, 'PAYOUT')).length, 1);
  assert.equal(state.sent, 1);
  assert.equal(state.signatures, 1);
});

test('winner, filled quantity and Safe ownership must match before signing', async (t) => {
  const { state, member, redeem, r } = await fixture(t, 14);
  state.winner = 2n;
  await assert.rejects(redeem(), /winner/);
  state.winner = 1n;
  state.owner = addr(5);
  await assert.rejects(redeem(), /Safe wallet owner/);
  state.owner = owner.address;
  state.threshold = 2;
  await assert.rejects(redeem(), /threshold/);
  state.threshold = 1;
  await assert.rejects(redeem({ ...(await member()), filledShares: '1' }), /confirmed shares/);
  const m = await member();
  await assert.rejects(
    redeem({
      ...m,
      clubWallet: { ...m.clubWallet, turnkeyWalletAddress: addr(42) },
    }),
    /wallet/
  );
  assert.equal(state.signatures, 0);
  assert.equal(state.sent, 0);
  assert.equal((await member()).redemptionAttempt, null);
  assert.equal((await repair(r, false)).status, 'repaired');
});

test('missing approval or a reverting simulation never signs or submits a redemption', async (t) => {
  const { state, member, redeem, r } = await fixture(t, 16);
  state.approvalMissing = true;
  await assert.rejects(redeem(), /Approve/);
  state.approvalMissing = false;
  state.simulationFails = true;
  await assert.rejects(redeem(), /reverted/i);
  assert.equal(state.signatures, 0);
  assert.equal(state.sent, 0);
  assert.equal((await member()).redemptionAttempt, null);
  state.simulationFails = false;
  assert.equal((await repair(r, false)).status, 'repaired');
});

test('a changed commitment address blocks both relay and credit', async (t) => {
  const { state, member, redeem, r } = await fixture(t, 17);
  const where = { predictionRoundId: r.id, type: 'COMMIT' };
  await db.ledgerEntry.updateMany({ where, data: { safeAddress: addr(99) } });
  await assert.rejects(redeem(), /original commitment/);
  assert.equal(state.signatures, 0);
  assert.equal(state.sent, 0);
  await db.ledgerEntry.updateMany({ where, data: { safeAddress: safe } });
  const receipt = await redeem();
  await db.ledgerEntry.updateMany({ where, data: { safeAddress: addr(99) } });
  await assert.rejects(worker.saveRedemption((await member()).id, receipt), /original commitment/);
  assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
  await db.ledgerEntry.updateMany({ where, data: { safeAddress: safe } });
  assert.equal((await repair(r, false)).status, 'repaired');
  assert.equal(state.sent, 1);
});

test('an earlier worker checkpoint is verified again before becoming spendable on the ledger', async (t) => {
  const { state, r, redeem, member } = await fixture(t, 15);
  const receipt = await redeem();
  const { Prisma } = require('@prediction-club/db');
  await db.predictionRoundMember.update({
    where: { id: (await member()).id },
    data: {
      redemptionTxHash: receipt.redemptionTxHash,
      redeemedAt: receipt.redeemedAt,
      redeemedAmount: receipt.payoutAmount,
      redemptionAttempt: Prisma.DbNull,
    },
  });
  state.finalized = 0;
  assert.equal(await runOnce('settlement-only', 25), 1);
  assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
  state.finalized = 2;
  assert.equal(await runOnce('settlement-only', 25), 0);
  assert.equal((await entries(r.id, 'PAYOUT')).length, 1);
  assert.equal(state.sent, 1);
});
