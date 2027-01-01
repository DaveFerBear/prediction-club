'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { afterSeed, db, ctx, request, addr, hash, round } = require('./fixtures.cjs');
const { POLYMARKET_CONTRACTS: contracts } = require('@prediction-club/shared/polymarket-contracts');

const markets = [
  { id: 'standard', conditionId: hash(1), token: 11n },
  { id: 'negative-risk', conditionId: hash(2), token: 22n },
];
let wallet, approvals, approved, shares;

afterSeed(async () => {
  wallet = await db.clubWallet.findFirstOrThrow({ where: { userId: 'admin' } });
  for (const [i, { id, conditionId, token }] of markets.entries()) {
    await round(id, 'RESOLVED', { time: new Date(1000 + i) });
    await db.predictionRound.update({
      where: { id },
      data: { conditionId, targetTokenId: String(token), outcome: 'Yes' },
    });
  }
});

// Keep the real session, wallet lookup, eligibility checks and market parsing.
// Stub external reads and stop at the boundary that would use a signer.
const rpc = require('@/lib/polymarket');
const provision = require('@/lib/club-wallet-provisioning');
require.cache[require.resolve('@/lib/polymarket')].exports = {
  ...rpc,
  createPolymarketPublicClient: () => ({
    async readContract({ address, functionName, args }) {
      assert.equal(args[0], addr(20));
      if (address === contracts.pUsd) return 0n;
      assert.equal(address, contracts.ctf);
      if (functionName === 'isApprovedForAll') return approved.has(args[1]);
      assert.equal(functionName, 'balanceOf');
      return shares.get(args[1]) ?? 0n;
    },
  }),
};
require.cache[require.resolve('@/lib/club-wallet-provisioning')].exports = {
  ...provision,
  approveClubRedemption: async (input) => approvals.push(input),
};
for (const name of ['club-redemption', 'polymarket-collateral', 'club-wallet-summary']) {
  delete require.cache[require.resolve('@/lib/' + name)];
}
const { clubWalletSummary } = require('@/lib/club-wallet-summary');
const { POST } = require('@/app/api/clubs/[slug]/wallet/approve-redemption/route');
require.cache[require.resolve('@/lib/polymarket')].exports = rpc;
require.cache[require.resolve('@/lib/club-wallet-provisioning')].exports = provision;

beforeEach(() => {
  approvals = [];
  approved = new Set();
  shares = new Map(markets.map(({ token }) => [token, 1000000n]));
});

function mockMarkets(t, split = false) {
  t.mock.method(global, 'fetch', async (url) => {
    const market = markets.find(
      (m) => url === rpc.POLYMARKET_CLOB_URL + '/markets/' + m.conditionId
    );
    assert.ok(market);
    return Response.json({
      version: 'v1',
      condition_id: market.conditionId,
      neg_risk: market.id === 'negative-risk',
      is_50_50_outcome: split,
      closed: true,
      accepting_orders: false,
      tokens: [
        { token_id: String(market.token), outcome: 'Yes', winner: !split },
        { token_id: '99', outcome: 'No', winner: false },
      ],
    });
  });
}

function post(overrides = {}, user = 'admin', context = ctx) {
  const body = {
    walletId: wallet.id,
    roundId: 'standard',
    intent: 'approve-standard-redemption',
    ...overrides,
  };
  const req = request(user, 'POST', body, '/wallet/approve-redemption');
  req.headers.set('content-type', 'application/json');
  return POST(req, context);
}

test('redemption approval requires the active wallet owner and exact club', async (t) => {
  mockMarkets(t);
  assert.equal((await post({}, null)).status, 401);
  assert.equal((await post({}, 'member')).status, 403);
  assert.equal((await post({}, 'admin', { params: { slug: 'other' } })).status, 403);
  const other = await db.clubWallet.findFirstOrThrow({ where: { userId: 'member' } });
  assert.equal((await post({ walletId: other.id }, 'member')).status, 409);
  assert.deepEqual(approvals, []);
});

test('redemption approval rejects caller-supplied operators, stale consent and absent wins', async (t) => {
  mockMarkets(t);
  assert.equal((await post({ operator: addr(30) })).status, 400);
  assert.equal((await post({ intent: 'approve-redemption' })).status, 400);
  assert.equal((await post({ roundId: 'private-round' })).status, 409);
  assert.equal((await post({ roundId: 'negative-risk' })).status, 409);
  assert.equal((await post({ intent: 'approve-negative-risk-redemption' })).status, 409);
  shares.delete(11n);
  assert.equal((await post()).status, 409);
  assert.deepEqual(approvals, []);
});

for (const { id } of markets) {
  test('redemption approval binds the verified ' + id + ' winner to its wallet', async (t) => {
    mockMarkets(t);
    const response = await post({ roundId: id, intent: 'approve-' + id + '-redemption' });
    assert.equal(response.status, 200);
    assert.deepEqual(approvals, [
      {
        adapter: id,
        organizationId: 'org-admin',
        walletAccountId: 'admin',
        walletAddress: addr(10),
        safeAddress: addr(20),
      },
    ]);
  });
}

test('redemption summary skips approved winners and shows only the next missing adapter', async (t) => {
  mockMarkets(t);
  const pending = async () => (await clubWalletSummary(wallet)).redemptionApproval;
  approved.add(contracts.negRiskCollateralAdapter);
  assert.equal((await pending()).adapter, 'standard');
  approved.clear();
  approved.add(contracts.collateralAdapter);
  const next = await pending();
  assert.equal(next.adapter, 'negative-risk');
  assert.equal(next.roundId, 'negative-risk');
  approved.add(contracts.negRiskCollateralAdapter);
  assert.equal(await pending(), null);
  assert.deepEqual(approvals, []);
});

test('a verified split enables approval only when it pays at least one base unit', async (t) => {
  mockMarkets(t, true);
  await db.predictionRound.update({ where: { id: 'standard' }, data: { outcome: '50/50' } });
  t.after(async () => {
    await db.predictionRound.update({ where: { id: 'standard' }, data: { outcome: 'Yes' } });
  });
  const pending = async () => (await clubWalletSummary(wallet)).redemptionApproval;
  shares.set(11n, 1n);
  assert.equal(await pending(), null);
  assert.equal((await post()).status, 409);
  shares.set(11n, 2n);
  assert.equal((await pending()).adapter, 'standard');
  assert.equal((await post({ intent: 'approve-negative-risk-redemption' })).status, 409);
  assert.deepEqual(approvals, []);
  assert.equal((await post()).status, 200);
  assert.deepEqual(
    approvals.map((a) => a.adapter),
    ['standard']
  );
});
