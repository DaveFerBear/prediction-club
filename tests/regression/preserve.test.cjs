'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  db,
  worker,
  request,
  ctx,
  round,
  entries,
  deposits,
  post,
  fakeTransfer,
  hash,
  addr,
} = require('./fixtures.cjs');
const { redeemMembers } = require('../../apps/chainworker/src/worker-state');
const club = require('@/app/api/clubs/[slug]/route');
const { computeClubPerformanceFromRounds: performance } = require('@/lib/performance');
const { sumLedgerAmounts, formatUsdAmount, slugify } = require('@prediction-club/shared');
const resolution = { outcome: 'Yes', resolvedAt: new Date() };

test('the shared entry point preserves exact signed micros, amount display and slugs', () => {
  assert.equal(
    sumLedgerAmounts([{ amount: '9007199254740993' }, { amount: '-9007199254740992' }]),
    '1'
  );
  assert.equal(formatUsdAmount('-1234500000'), '-1,234.50');
  assert.equal(slugify('  Club _ 42! '), 'club-42');
});

test('settled and open returns respect the cutoff, zero prices and resolved outcomes', () => {
  const now = new Date('2026-12-16T00:00:00Z');
  const cutoff = now.valueOf() - 30 * 86400000;
  const settled = [cutoff - 1, cutoff].map((t) => ({
    predictionRound: { createdAt: new Date(t) },
    commitAmount: '1000000',
    payoutAmount: '1500000',
  }));
  const open = (status, targetTokenId, outcome = null) => ({
    predictionRound: { createdAt: now, status, targetTokenId, outcome, targetOutcome: 'Yes' },
    commitAmount: '1000000',
    orderPrice: '0.50',
  });
  const result = performance(settled, 30, now, {
    members: [open('COMMITTED', 'a'), open('COMMITTED', 'missing'), open('RESOLVED', 'b', 'yes')],
    prices: new Map([
      ['a', '0'],
      ['b', '0.1'],
    ]),
  });
  assert.equal(result.realizedPnl, '500000');
  assert.equal(result.unrealizedPnl, '0');
  assert.equal(result.simpleReturn, 1 / 6);
});

test('club edit is denied to anonymous and non-admin requests and persists for an admin', async () => {
  const edit = (user) =>
    club.PATCH(request(user, 'PATCH', { name: 'Renamed', isPublic: false }), ctx);
  assert.equal((await edit(null)).status, 401);
  assert.equal((await edit('member')).status, 403);
  assert.equal((await edit('admin')).status, 200);
  const read = await club.GET(request('member'), ctx);
  assert.equal(read.status, 200);
  assert.equal((await read.json()).data.name, 'Renamed');
});

test('an inactive outsider cannot deposit, and a sequential replay credits the member once', async (t) => {
  const tx = hash(1),
    verifications = fakeTransfer(t, tx);
  assert.equal((await post(tx, 'visitor')).status, 403);
  assert.equal((await post(tx)).status, 200);
  assert.equal((await post(tx)).status, 200);
  assert.equal(verifications(), 1);
  const rows = await deposits(tx);
  assert.deepEqual(
    rows.map((r) => [r.userId, r.safeAddress, r.amount, r.asset]),
    [['admin', addr(20), '1000000', 'pUSD']]
  );
});

test('a transfer to a different Safe never credits the requesting wallet', async (t) => {
  const tx = hash(2);
  fakeTransfer(t, tx, { to: addr(21) });
  const res = await post(tx);
  assert.ok(res.status >= 400);
  assert.equal((await deposits(tx)).length, 0);
});

test('only pUSD-only pending commitments can enter execution', async () => {
  await round('modern', 'PENDING');
  await round('old', 'PENDING', { asset: 'USDC.e' });
  await round('mixed', 'PENDING');
  await db.ledgerEntry.create({
    data: {
      predictionRoundId: 'mixed',
      asset: 'USDC.e',
      amount: '-1',
      userId: 'member',
      clubId: ctx.params.slug,
      safeAddress: addr(21),
      type: 'COMMIT',
    },
  });
  const ids = (await worker.listRoundsToExecute(100)).map((r) => r.id);
  assert.ok(ids.includes('modern'));
  assert.ok(!ids.includes('old') && !ids.includes('mixed'));
});

async function oneWinner(fn) {
  const results = await Promise.allSettled([fn(), fn()]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'P2025');
}
test('two workers race for a BUY, and an ambiguous submission cannot be refunded', async () => {
  const { id } = await round('race', 'PENDING');
  await oneWinner(() => worker.claimOrder(id + '-admin'));
  await assert.rejects(worker.cancelRoundAndRevertCommits(id, 'timeout'), /outstanding submission/);
  assert.equal((await db.predictionRound.findUniqueOrThrow({ where: { id } })).status, 'PENDING');
  assert.equal((await entries(id, 'ADJUSTMENT')).length, 0);
});

test('two workers cancelling the same unsubmitted round produce one refund per member', async () => {
  const { id } = await round('refund', 'PENDING', { userIds: ['admin', 'member'] });
  await oneWinner(() => worker.cancelRoundAndRevertCommits(id, 'fixture'));
  const refunds = await entries(id, 'ADJUSTMENT');
  assert.deepEqual(refunds.map((r) => r.userId).sort(), ['admin', 'member']);
  assert.ok(refunds.every((r) => r.amount === '1000000' && r.asset === 'pUSD'));
  assert.equal(sumLedgerAmounts([...refunds, ...(await entries(id, 'COMMIT'))]), '0');
});

test('Arsenal-style win survives a failed second redemption, restart and simultaneous settlement', async () => {
  const r = await round('win', 'COMMITTED', { userIds: ['admin', 'member'] });
  await worker.markRoundResolved(r.id, resolution);
  const refresh = () => worker.getRoundMembers(r.id);
  const calls = [];
  async function redeem(m) {
    calls.push(m.userId);
    if (calls.length === 2) throw Error('temporary problem');
    return {
      asset: 'pUSD',
      payoutAmount: '1750000',
      redemptionTxHash: hash(m.userId === 'admin' ? 3 : 4),
      redeemedAt: new Date(),
    };
  }
  await assert.rejects(
    redeemMembers(await refresh(), redeem, worker.saveRedemption),
    /temporary problem/
  );
  assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
  const payouts = await redeemMembers(await refresh(), redeem, worker.saveRedemption);
  assert.deepEqual(calls, ['admin', 'member', 'member']);
  const members = await refresh();
  await oneWinner(() => worker.settleRound(r, members, payouts, resolution));
  const credits = await entries(r.id, 'PAYOUT');
  assert.deepEqual(credits.map((c) => c.txHash).sort(), [hash(3), hash(4)]);
  assert.equal(sumLedgerAmounts(credits), '3500000');
  assert.ok(credits.every((c) => c.asset === 'pUSD'));
  assert.ok((await refresh()).every((m) => m.settledAt && m.pnlAmount === '750000'));
  assert.equal(
    (await db.predictionRound.findUniqueOrThrow({ where: { id: r.id } })).status,
    'SETTLED'
  );
});

test('duplicate receipts roll back settlement with no partial credits', async () => {
  const r = await round('bad', 'RESOLVED', { userIds: ['admin', 'member'] });
  const members = await worker.getRoundMembers(r.id);
  const payouts = members.map((m) => ({
    userId: m.userId,
    redemptionTxHash: hash(5),
    payoutAmount: '1',
    asset: 'pUSD',
  }));
  await assert.rejects(
    worker.settleRound(r, members, payouts, resolution),
    /receipt already assigned/
  );
  assert.equal(
    (await db.predictionRound.findUniqueOrThrow({ where: { id: r.id } })).status,
    'RESOLVED'
  );
  assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
  assert.ok((await worker.getRoundMembers(r.id)).every((m) => !m.settledAt));
});

test('a settled loss records the exact negative P&L without a payout row', async () => {
  const r = await round('loss', 'RESOLVED');
  const members = await worker.getRoundMembers(r.id);
  await worker.settleRound(r, members, [{ userId: 'admin', payoutAmount: '0', asset: 'pUSD' }], {
    ...resolution,
    outcome: 'No',
  });
  const [member] = await worker.getRoundMembers(r.id);
  assert.ok(member.settledAt);
  assert.equal(member.pnlAmount, '-1000000');
  assert.equal((await entries(r.id, 'PAYOUT')).length, 0);
});

// Exercise the hook callback without the root providers. This does not simulate DOM updates.
async function attemptDeposit(t, rejectSwitch) {
  const React = require('react');
  const { renderToString } = require('react-dom/server');
  const { useClubWalletDeposit } = require('@/hooks/use-club-wallet-deposit');
  let submit;
  function Consumer() {
    submit = useClubWalletDeposit(ctx.params.slug).submitDeposit;
    return null;
  }
  renderToString(React.createElement(Consumer));
  const calls = [],
    posts = [];
  const txHash = hash(22);
  global.window = {
    ethereum: {
      request: async ({ method, params }) => {
        calls.push({ method, params });
        switch (method) {
          case 'eth_requestAccounts':
            return [addr(1)];
          case 'eth_chainId':
            return '0x1';
          case 'wallet_switchEthereumChain':
            if (rejectSwitch) throw Error('rejected');
            return null;
          case 'eth_sendTransaction':
            return txHash;
          case 'eth_getTransactionReceipt':
            return { status: '0x1' };
          default:
            throw Error(method);
        }
      },
    },
  };
  t.after(() => {
    delete global.window;
  });
  t.mock.method(global, 'fetch', async (url, init) => {
    posts.push({
      url,
      method: init.method,
      credentials: init.credentials,
      body: JSON.parse(init.body),
    });
    return Response.json({ success: true, data: { txHash } });
  });
  await submit({ amount: '1.234567', clubWalletAddress: addr(20) });
  assert.deepEqual(calls[2], {
    method: 'wallet_switchEthereumChain',
    params: [{ chainId: '0x89' }],
  });
  return { calls, posts, txHash };
}

test('a rejected Polygon switch stops before sending or recording a transfer', async (t) => {
  const { calls, posts } = await attemptDeposit(t, true);
  assert.equal(calls.length, 3);
  assert.equal(posts.length, 0);
});

test('the hook requests one correctly encoded transfer, waits for a receipt and posts exact micros', async (t) => {
  const { calls, posts, txHash } = await attemptDeposit(t, false);
  const { decodeFunctionData, erc20Abi } = require('viem');
  const { POLYMARKET_CONTRACTS } = require('@prediction-club/shared/polymarket-contracts');
  assert.deepEqual(
    calls.map((c) => c.method),
    [
      'eth_requestAccounts',
      'eth_chainId',
      'wallet_switchEthereumChain',
      'eth_sendTransaction',
      'eth_getTransactionReceipt',
    ]
  );
  const [tx] = calls[3].params;
  assert.equal(tx.to, POLYMARKET_CONTRACTS.pUsd);
  assert.equal(tx.from, addr(1));
  assert.equal(tx.value, '0x0');
  const transfer = decodeFunctionData({ abi: erc20Abi, data: tx.data });
  assert.equal(transfer.functionName, 'transfer');
  assert.equal(transfer.args[0].toLowerCase(), addr(20));
  assert.equal(transfer.args[1], 1234567n);
  assert.deepEqual(calls[4].params, [txHash]);
  assert.deepEqual(posts, [
    {
      url: '/api/clubs/private-fixture/wallet/deposit',
      method: 'POST',
      credentials: 'include',
      body: { amount: '1234567', txHash },
    },
  ]);
});
