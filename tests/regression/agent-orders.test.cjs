'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED = 'true';
const { db, afterSeed, worker, addr, hash, entries } = require('./fixtures.cjs');
const { GammaController, PredictionRoundController } = require('@/controllers');
const { agentOwnerEmail, utcDayStart } = require('@/lib/agent-orders');
const {
  decodeFunctionData,
  encodeFunctionResult,
  maxUint256,
  multicall3Abi,
  toHex,
} = require('viem');

afterSeed(async () => {
  await db.user.update({ where: { id: 'admin' }, data: { email: agentOwnerEmail } });
});

async function club(slug, n) {
  const wallets = ['admin', 'member'].map((userId, i) => ({
    id: slug + '-' + userId,
    userId,
    turnkeyWalletAddress: addr(n + i),
    polymarketSafeAddress: addr(n + 2 + i),
    turnkeyWalletAccountId: userId,
    turnkeyDelegatedUserId: userId,
    turnkeyPolicyId: userId,
    provisioningStatus: 'READY',
    polymarketApiKeyId: 'fixture',
    polymarketApiSecret: 'fixture',
    polymarketApiPassphrase: 'fixture',
  }));
  await db.club.create({
    data: {
      id: slug,
      slug,
      name: slug,
      createdByUserId: 'admin',
      members: { create: [{ userId: 'admin', role: 'ADMIN' }, { userId: 'member' }] },
      clubWallets: { create: wallets },
    },
  });
  return wallets;
}

function order(clubSlug, id = 1, overrides = {}) {
  return {
    clubSlug,
    adminUserId: 'admin',
    marketId: String(id),
    marketSlug: 'market-' + id,
    conditionId: hash(id),
    targetTokenId: String(id * 2),
    targetOutcome: 'Yes',
    marketEndAt: new Date(Date.now() + 3600000).toISOString(),
    commitAmount: '1100000',
    ...overrides,
  };
}

const submit = (input, safe) => PredictionRoundController.createPredictionRound(input, safe);

// Exercise the real fee, approval and available-balance checks against simulated reads.
function marketReads(t) {
  const state = { balance: 10000000n, allowance: maxUint256, safes: new Set() };
  t.mock.method(GammaController, 'getMarket', async (id) => ({
    conditionId: hash(Number(id)),
    version: 'v1',
    closed: false,
    acceptingOrders: true,
    clobTokenIds: [String(id * 2), String(id * 2 + 1)],
    outcomes: ['Yes', 'No'],
  }));
  t.mock.method(global, 'fetch', async (url, init) => {
    const { origin, pathname, searchParams } = new URL(url);
    if (origin === 'https://clob.polymarket.com') {
      assert.equal(init.method ?? 'GET', 'GET');
      if (pathname.startsWith('/clob-markets/')) {
        const c = pathname.split('/').at(-1);
        const token = Number(c) * 2;
        return Response.json({
          c,
          t: [{ t: String(token) }, { t: String(token + 1) }],
          fd: { r: 0.05, e: 1 },
        });
      }
      assert.equal(pathname, '/book');
      const token = searchParams.get('token_id');
      return Response.json({
        asset_id: token,
        market: hash(Number(token) / 2),
        asks: [{ price: '0.5', size: '50' }],
      });
    }
    assert.equal(origin, 'https://rpc.invalid');
    const { id, method, params } = JSON.parse(init.body);
    assert.equal(method, 'eth_call');
    const {
      args: [calls],
    } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data });
    const result = encodeFunctionResult({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      result: calls.map(({ callData }) => {
        state.safes.add('0x' + callData.slice(34, 74));
        const values = {
          '0x70a08231': state.balance,
          '0xdd62ed3e': state.allowance,
          '0xe985e9c5': 1n,
        };
        const value = values[callData.slice(0, 10)];
        assert.notEqual(value, undefined);
        return { success: true, returnData: toHex(value, { size: 32 }) };
      }),
    });
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  return state;
}

test('different concurrent markets reserve one fee-inclusive 1.10 pUSD stake for the agent alone', async (t) => {
  const slug = 'openai-predicts';
  const [agent] = await club(slug, 100);
  const safe = agent.polymarketSafeAddress;
  const state = marketReads(t);
  const results = await Promise.allSettled([
    submit(order(slug, 1), safe),
    submit(order(slug, 2), safe),
  ]);
  assert.deepEqual(
    results.filter((r) => r.status === 'rejected').map((r) => r.reason.code),
    ['AGENT_DAILY_LIMIT']
  );
  const { value: created } = results.find((r) => r.status === 'fulfilled');
  assert.equal(created.status, 'PENDING');
  assert.equal(created.createdByUserId, 'admin');
  assert.equal(created.stakeTotal, '1100000');
  assert.deepEqual(
    created.members.map((m) => [m.userId, m.commitAmount]),
    [['admin', '1100000']]
  );
  assert.deepEqual(state.safes, new Set([safe]));
  const where = { clubId: slug };
  const ledger = await db.ledgerEntry.findMany({ where });
  assert.deepEqual(
    ledger.map((e) => [
      e.predictionRoundId,
      e.userId,
      e.clubWalletId,
      e.safeAddress,
      e.type,
      e.amount,
      e.asset,
    ]),
    [[created.id, 'admin', agent.id, safe, 'COMMIT', '-1100000', 'pUSD']]
  );

  await worker.cancelRoundAndRevertCommits(created.id, 'No fill');
  assert.deepEqual(
    (await entries(created.id, 'ADJUSTMENT')).map((e) => [e.userId, e.amount]),
    [['admin', '1100000']]
  );
  await assert.rejects(submit(order(slug, 3), safe), { code: 'AGENT_DAILY_LIMIT' });
  const only = await db.predictionRound.findMany({ where, select: { status: true } });
  assert.deepEqual(only, [{ status: 'CANCELLED' }]);
});

test('the cap resets at UTC midnight by club and an older pending order still blocks another submission', async (t) => {
  assert.equal(
    utcDayStart(new Date('2026-12-31T19:00:00-05:00')).toISOString(),
    '2027-01-01T00:00:00.000Z'
  );
  const slug = 'macro-pulse';
  const [agent] = await club(slug, 110);
  const safe = agent.polymarketSafeAddress;
  marketReads(t);
  const prior = await submit(order(slug), safe);
  await db.predictionRound.update({
    where: { id: prior.id },
    data: { createdAt: new Date(utcDayStart(prior.createdAt).getTime() - 1) },
  });
  await assert.rejects(submit(order(slug, 2), safe), { code: 'AGENT_DAILY_LIMIT' });
  const [other] = await club('daily-sports', 120);
  await submit(order('daily-sports', 2), other.polymarketSafeAddress);
  await worker.cancelRoundAndRevertCommits(prior.id, 'No fill');
  const next = await submit(order(slug, 2), safe);
  assert.notEqual(next.id, prior.id);
});

test('scheduled scope rejects an unlisted club, different Safe, wrong budget, unrelated admin and missing credentials', async (t) => {
  const slug = 'hft-gods';
  const [agent, member] = await club(slug, 130);
  const [disabled] = await club('team-canada', 140);
  const safe = agent.polymarketSafeAddress;
  const state = marketReads(t);
  const scope = { code: 'AGENT_SCOPE' };
  await assert.rejects(submit(order('team-canada'), disabled.polymarketSafeAddress), scope);
  await assert.rejects(submit(order(slug), member.polymarketSafeAddress), scope);
  for (const commitAmount of ['1099999', '1100001'])
    await assert.rejects(submit(order(slug, 1, { commitAmount }), safe), scope);
  const memberOrder = order(slug, 1, { adminUserId: 'member' });
  await assert.rejects(submit(memberOrder, member.polymarketSafeAddress), { code: 'FORBIDDEN' });
  await db.clubMember.update({
    where: { clubId_userId: { clubId: slug, userId: 'member' } },
    data: { role: 'ADMIN' },
  });
  await assert.rejects(submit(memberOrder, member.polymarketSafeAddress), scope);
  await db.clubWallet.update({ where: { id: agent.id }, data: { polymarketApiSecret: null } });
  await assert.rejects(submit(order(slug), safe), scope);
  assert.equal(state.safes.size, 0);
  const where = { clubId: { in: [slug, 'team-canada'] } };
  assert.equal(await db.predictionRound.count({ where }), 0);
  assert.equal(await db.ledgerEntry.count({ where }), 0);
});

test('scheduled buys still require approvals, full available funds and enough time to execute', async (t) => {
  const slug = 'us-politics-daily';
  const [agent] = await club(slug, 150);
  const safe = agent.polymarketSafeAddress;
  const state = marketReads(t);
  state.allowance = 0n;
  await assert.rejects(submit(order(slug), safe), { code: 'APPROVALS_REQUIRED' });
  state.allowance = maxUint256;
  state.balance = 1099999n;
  await assert.rejects(submit(order(slug), safe), { code: 'INSUFFICIENT_PUSD' });
  state.balance = 1100000n;
  const closing = order(slug, 1, { marketEndAt: new Date(Date.now() + 60000).toISOString() });
  await assert.rejects(submit(closing, safe), { code: 'MARKET_CLOSING' });
  assert.equal(await db.ledgerEntry.count({ where: { clubId: slug } }), 0);
  const created = await submit(order(slug), safe);
  assert.equal(created.stakeTotal, '1100000');
});

test('Chainworker pins scheduled V2 to the current agent reservation and rechecks it at claim', async (t) => {
  const {
    orderScope,
    StaleScheduledOrder,
  } = require('../../apps/chainworker/src/controllers/scheduled-order');
  const { claimOrder } = require('../../apps/chainworker/src/controllers/order-accounting');
  const slug = 'crypto-vol-swing';
  const [wallet] = await club(slug, 190);
  const safe = wallet.polymarketSafeAddress;
  marketReads(t);
  const created = await submit(order(slug, 12), safe);
  const [member] = await worker.getRoundMembers(created.id, 'execution');
  const before = process.env.AGENT_WRAP_SAFES_JSON;
  t.after(() => {
    if (before === undefined) delete process.env.AGENT_WRAP_SAFES_JSON;
    else process.env.AGENT_WRAP_SAFES_JSON = before;
  });
  process.env.AGENT_WRAP_SAFES_JSON = JSON.stringify({ [slug]: addr(381) });
  await assert.rejects(orderScope(db, created, member), /reservation/);
  process.env.AGENT_WRAP_SAFES_JSON = JSON.stringify({ [slug]: safe });
  assert.deepEqual(await orderScope(db, created, member), {
    scheduled: true,
    expectedProtocol: 'v1',
  });
  const conditionId = '0x01' + '12'.repeat(30) + '00';
  const round = await db.predictionRound.update({
    where: { id: created.id },
    data: { conditionId, targetTokenId: String(BigInt(conditionId)) },
  });
  await assert.rejects(orderScope(db, round, member), /reservation/);
  const where = { predictionRoundId: round.id, type: 'COMMIT' };
  await db.ledgerEntry.updateMany({
    where,
    data: { metadata: { source: 'scheduled-agent', protocol: 'v2' } },
  });
  const scope = await orderScope(db, round, member);
  assert.deepEqual(scope, { scheduled: true, expectedProtocol: 'v2' });
  await assert.rejects(claimOrder(round, member, hash(801)), /scope changed/);
  const yesterday = await db.predictionRound.update({
    where: { id: created.id },
    data: { createdAt: new Date(round.createdAt.getTime() - 86400000) },
  });
  await assert.rejects(orderScope(db, yesterday, member), StaleScheduledOrder);
  await db.predictionRound.update({
    where: { id: created.id },
    data: { createdAt: round.createdAt },
  });
  await claimOrder(round, member, hash(802), scope);
  const saved = await worker.getRoundMembers(round.id, 'execution');
  assert.equal(saved[0].orderDigest, hash(802));
});
