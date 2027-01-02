'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getAddress, maxUint256 } = require('viem');
const { deriveSafe } = require('@polymarket/builder-relayer-client/dist/builder/derive');
const { getContractConfig } = require('@polymarket/builder-relayer-client/dist/config');

// Each test file runs in an isolated process. Provide no real DB, RPC or signer.
const db = { user: {}, clubWallet: {} };
globalThis.prisma = db;
Object.assign(process.env, {
  NEXT_PUBLIC_DEFAULT_CHAIN_ID: '137',
  POLYGON_RPC_URL: 'https://rpc.invalid',
  NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED: 'true',
  TURNKEY_API_BASE_URL: 'https://api.turnkey.com',
  TURNKEY_ORGANIZATION_ID: 'fixture',
  TURNKEY_API_PUBLIC_KEY: 'fixture',
  TURNKEY_API_PRIVATE_KEY: 'fixture',
  POLYMARKET_RELAYER_URL: 'https://relayer-v2.polymarket.com',
  POLY_BUILDER_API_KEY: 'fixture',
  POLY_BUILDER_SECRET: 'fixture',
  POLY_BUILDER_PASSPHRASE: 'fixture',
});
delete process.env.AGENT_TAP_PRIVATE_KEY;
const chain = {};
const path = require.resolve('../../apps/web/src/lib/polymarket.ts');
const polygon = require(path);
require.cache[path].exports = { ...polygon, createPolymarketPublicClient: () => chain };
const {
  provisionFanWallet,
  verifyFanWallet,
} = require('../../apps/web/src/scripts/agents/first-match-wallet.ts');
const { ClubWalletController } = require('../../apps/web/src/controllers/ClubWalletController.ts');
delete globalThis.prisma;

const destination = { clubId: 'club', userId: 'agent' };
const owner = '0x' + '11'.repeat(20);
const safe = getAddress(deriveSafe(owner, getContractConfig(137).SafeContracts.SafeFactory));
const verificationFailed = { message: 'Fan wallet verification failed' };
const provisioningFailed = { message: 'Fan wallet provisioning failed' };

function fixture(t) {
  const wallet = {
    id: 'wallet',
    turnkeyWalletAddress: owner,
    turnkeyWalletAccountId: 'account',
    turnkeyDelegatedUserId: 'delegate',
    turnkeyPolicyId: 'strict-default-v1',
    user: { turnkeyEndUserId: 'delegate' },
    polymarketSafeAddress: safe,
    polymarketApiKeyId: 'fixture',
    polymarketApiSecret: Buffer.from('fixture').toString('base64'),
    polymarketApiPassphrase: 'fixture',
  };
  const agent = {
    turnkeySubOrgId: 'fixture',
    turnkeyEndUserId: 'delegate',
    _count: { clubWallets: 98 },
  };
  db.user.findFirstOrThrow = async ({ where }) => {
    assert.deepEqual(where.clubWallets, { none: { clubId: 'club' } });
    assert.equal(where.id, 'agent');
    assert.equal(where.turnkeySubOrgId, agent.turnkeySubOrgId);
    return agent;
  };
  db.clubWallet.findFirstOrThrow = async ({ where }) => {
    assert.equal(where.provisioningStatus, 'READY');
    assert.equal(where.userId, 'agent');
    assert.equal(where.clubId, 'club');
    assert.equal(where.isDisabled, false);
    return wallet;
  };
  const create = t.mock.method(ClubWalletController, 'ensureClubWallet', async () => wallet);
  const state = {
    getOwners: [owner],
    getThreshold: 1n,
    balanceOf: 0n,
    allowance: maxUint256,
    isApprovedForAll: true,
  };
  chain.getChainId = async () => 137;
  chain.getBlock = async ({ blockTag }) => {
    assert.equal(blockTag, 'finalized');
    return { number: 123n };
  };
  chain.readContract = t.mock.fn(async ({ functionName, blockNumber }) => {
    assert.equal(blockNumber, 123n);
    return state[functionName];
  });
  const http = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    if (url === 'https://polymarket.com/api/geoblock')
      return Response.json({ blocked: false, country: 'GB' });
    assert.equal(
      String(url),
      'https://clob.polymarket.com/balance-allowance?asset_type=COLLATERAL&signature_type=2'
    );
    assert.equal(opts.method ?? 'GET', 'GET');
    assert.equal(opts.headers.POLY_ADDRESS, owner);
    assert.ok(opts.headers.POLY_SIGNATURE);
    return Response.json({ balance: '0' });
  });
  return { wallet, agent, create, http, state };
}

test('provisioning creates only the scoped wallet, stops at 99 club wallets, hides SDK errors', async (t) => {
  const { create, agent } = fixture(t);
  await provisionFanWallet(destination, 'delegate');
  assert.deepEqual(create.mock.calls[0].arguments, [
    { ...destination, newAgent: { subOrgId: 'fixture', endUserId: 'delegate' } },
  ]);
  await assert.rejects(provisionFanWallet(destination, 'replacement'), provisioningFailed);
  agent._count.clubWallets = 99;
  await assert.rejects(provisionFanWallet(destination, 'delegate'), provisioningFailed);
  db.user.findFirstOrThrow = async () => {
    throw new Error('SDK payload');
  };
  await assert.rejects(provisionFanWallet(destination, 'delegate'), provisioningFailed);
  assert.equal(create.mock.callCount(), 1);
});

test('wrong chain, blocked egress or changed relayer prevent creation', async (t) => {
  const { create, http } = fixture(t);
  chain.getChainId = async () => 80002;
  await assert.rejects(provisionFanWallet(destination, 'delegate'), provisioningFailed);
  chain.getChainId = async () => 137;
  http.mock.mockImplementationOnce(async () => Response.json({ blocked: true }));
  await assert.rejects(provisionFanWallet(destination, 'delegate'), provisioningFailed);
  const old = process.env.POLYMARKET_RELAYER_URL;
  t.after(() => {
    process.env.POLYMARKET_RELAYER_URL = old;
  });
  process.env.POLYMARKET_RELAYER_URL = 'https://other.invalid';
  await assert.rejects(provisionFanWallet(destination, 'delegate'), provisioningFailed);
  assert.equal(create.mock.callCount(), 0);
});

test('verification reads ownership and all approvals at one finalized block and checks CLOB access without creating anything', async (t) => {
  const { create, http } = fixture(t);
  assert.deepEqual(await verifyFanWallet(destination), { walletId: 'wallet', owner, safe });
  assert.equal(chain.readContract.mock.callCount(), 11);
  assert.equal(http.mock.callCount(), 1);
  assert.equal(create.mock.callCount(), 0);
  http.mock.mockImplementationOnce(async () =>
    Response.json({ error: 'details' }, { status: 401 })
  );
  await assert.rejects(verifyFanWallet(destination), verificationFailed);
});

test('wrong delegate, unexpected Safe, additional owner or missing approval fail before using credentials', async (t) => {
  const { wallet, state, http } = fixture(t);
  for (const [target, key, value] of [
    [wallet, 'turnkeyDelegatedUserId', 'other'],
    [wallet, 'polymarketSafeAddress', owner],
    [wallet, 'polymarketApiPassphrase', ''],
    [state, 'getOwners', [owner, safe]],
    [state, 'getThreshold', 2n],
    [state, 'allowance', 1n],
    [state, 'isApprovedForAll', false],
  ]) {
    const original = target[key];
    target[key] = value;
    await assert.rejects(verifyFanWallet(destination), verificationFailed);
    target[key] = original;
  }
  assert.equal(http.mock.callCount(), 0);
});
