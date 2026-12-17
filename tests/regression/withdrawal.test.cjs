'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
// fixtures imports the prediction controller, which snapshots availability at load time.
process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED = 'true';
const { db, ctx, request, addr, hash } = require('./fixtures.cjs');
const { getAddress } = require('viem');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { deriveSafe } = require('@polymarket/builder-relayer-client/dist/builder/derive');
const { getContractConfig } = require('@polymarket/builder-relayer-client/dist/config');
const { withdrawalPayload } = require('@/lib/withdrawal');
const { GammaController, PredictionRoundController } = require('@/controllers');

const recipient = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const balances = { pUSD: 3000000n, 'USDC.e': 20413n };
const stamp = '30' + '11'.repeat(68);
let wallet,
  nonce = 20,
  signatures,
  broadcasts,
  lostResponse,
  denyProof;

// Mock only external I/O. The real Safe derivation, recipient signature check,
// session cookies, club locks, withdrawal rows and order reservations run unchanged.
function replace(path, overrides) {
  const original = require(path);
  const module = require.cache[require.resolve(path)];
  module.exports = { ...original, ...overrides };
  return () => {
    module.exports = original;
  };
}
const restoreSigning = replace('@/lib/turnkey-server', {
  async signInteractiveWithdrawal(plan, proof, endUserId) {
    signatures.push({ plan, endUserId });
    if (denyProof) throw Error('invalid identity');
    return '0x' + '22'.repeat(65);
  },
});
const restoreRelay = replace('@/lib/withdrawal-relay', {
  async readSafeFunds() {
    return { nonce: String(nonce), balances, fromBlock: 777n };
  },
  async prepareRelay(plan) {
    return async () => {
      const { id } = withdrawalPayload(plan);
      const saved = await db.withdrawal.findUnique({ where: { id } });
      broadcasts.push({ id, status: saved?.status });
      if (lostResponse) throw Error('lost reply after POST');
      return 'relay-id';
    };
  },
});
const api = require('@/app/api/clubs/[slug]/wallet/withdraw/route');
restoreSigning();
restoreRelay();

beforeEach(async () => {
  const owner = getAddress(addr(10));
  const safe = getAddress(deriveSafe(owner, getContractConfig(137).SafeContracts.SafeFactory));
  wallet = await db.clubWallet.update({
    where: { userId_clubId: { userId: 'admin', clubId: ctx.params.slug } },
    data: { polymarketSafeAddress: safe },
  });
  nonce++;
  signatures = [];
  broadcasts = [];
  lostResponse = false;
  denyProof = false;
  await db.user.update({ where: { id: 'admin' }, data: { primaryWithdrawalAddress: null } });
  await db.withdrawal.updateMany({
    where: { clubWalletId: wallet.id, status: 'PENDING' },
    data: { status: 'FAILED' },
  });
});
const read = async (user = 'admin') =>
  api.GET(request(user, 'GET', undefined, '/wallet/withdraw'), ctx);
const post = async (body, user = 'admin', headers = {}) => {
  const req = request(user, 'POST', body, '/wallet/withdraw');
  req.headers.set('content-type', 'application/json');
  for (const [key, value] of Object.entries(headers)) req.headers.set(key, value);
  return api.POST(req, ctx);
};
async function confirmation(overrides = {}, account = recipient) {
  const fields = {
    walletId: wallet.id,
    amount: '2000000',
    nonce: String(nonce),
    destination: account.address,
    timestampMs: String(Date.now()),
    asset: 'pUSD',
    ...overrides,
  };
  const { message } = withdrawalPayload({
    ...fields,
    owner: getAddress(wallet.turnkeyWalletAddress),
    safe: wallet.polymarketSafeAddress,
    organizationId: 'org-admin',
  });
  const destinationSignature = await account.signMessage({ message });
  return {
    ...fields,
    proof: {
      publicKey: '02' + '11'.repeat(32),
      oidcToken: 'fixture',
      identitySignature: stamp,
      signingSignature: stamp,
      destinationSignature,
    },
  };
}
const current = () =>
  db.withdrawal.findMany({ where: { clubWalletId: wallet.id, nonce: String(nonce) } });

test('withdrawal quote nets reserved pUSD without subtracting it from legacy cash', async () => {
  const response = await read();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const { data } = await response.json();
  assert.equal(data.walletId, wallet.id);
  assert.equal(data.safe, wallet.polymarketSafeAddress);
  assert.equal(data.nonce, String(nonce));
  assert.deepEqual(data.available, { pUSD: '2000000', 'USDC.e': '20413' });
  for (const terms of [{ amount: '2000001' }, { amount: '20414', asset: 'USDC.e' }]) {
    assert.equal((await post(await confirmation(terms))).status, 409);
  }
  assert.equal((await current()).length, 0);
  assert.equal(broadcasts.length, 0);
});

test('withdrawal requires an active owner, correct wallet and same-origin JSON', async () => {
  const body = await confirmation();
  for (const [id, status] of [
    [null, 401],
    ['visitor', 403],
  ]) {
    assert.equal((await read(id)).status, status);
    assert.equal((await post(body, id)).status, status);
  }
  const memberSafe = getAddress(
    deriveSafe(getAddress(addr(11)), getContractConfig(137).SafeContracts.SafeFactory)
  );
  await db.clubWallet.update({
    where: { userId_clubId: { userId: 'member', clubId: ctx.params.slug } },
    data: { polymarketSafeAddress: memberSafe },
  });
  assert.equal((await read('member')).status, 200);
  assert.equal((await post(body, 'member')).status, 403);
  const membership = { clubId_userId: { userId: 'member', clubId: ctx.params.slug } };
  await db.clubMember.update({ where: membership, data: { status: 'REMOVED' } });
  try {
    assert.equal((await read('member')).status, 403);
  } finally {
    await db.clubMember.update({ where: membership, data: { status: 'ACTIVE' } });
  }
  assert.equal((await post({ ...body, walletId: 'different-wallet' })).status, 403);
  assert.equal((await post({ ...body, destination: wallet.polymarketSafeAddress })).status, 403);
  assert.equal((await post(body, 'admin', { 'sec-fetch-site': 'cross-site' })).status, 400);
  assert.equal((await post(body, 'admin', { 'content-type': 'text/plain' })).status, 400);
  assert.equal(signatures.length, 0);
  assert.equal(broadcasts.length, 0);
});

test('expired, replayed-nonce, altered and invalid confirmations cannot reserve funds', async () => {
  const body = await confirmation();
  for (const fields of [{ amount: '1' }, { asset: 'USDC.e' }, { destination: other.address }]) {
    assert.equal((await post({ ...body, ...fields })).status, 403);
  }
  assert.equal((await post({ ...body, amount: '-1' })).status, 400);
  assert.equal(
    (await post(await confirmation({ timestampMs: String(Date.now() - 360000) }))).status,
    409
  );
  assert.equal(signatures.length, 0);
  assert.equal((await post(await confirmation({ nonce: String(nonce - 1) }))).status, 409);
  denyProof = true;
  assert.equal((await post(body)).status, 403);
  assert.equal((await current()).length, 0);
  assert.equal(broadcasts.length, 0);
  assert.equal(
    (await db.user.findUniqueOrThrow({ where: { id: 'admin' } })).primaryWithdrawalAddress,
    null
  );
});

test('simultaneous confirmations broadcast once and pin the first verified recipient', async () => {
  const body = await confirmation({ asset: 'USDC.e', amount: '20413' });
  const responses = await Promise.all([post(body), post(body)]);
  assert.ok(responses.every((r) => [200, 202].includes(r.status)));
  const [first, second] = await Promise.all(responses.map((r) => r.json()));
  assert.equal(first.data.id, second.data.id);
  const rows = await current();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.id, first.data.id);
  assert.equal(row.asset, 'USDC.e');
  assert.equal(row.amount, '20413');
  assert.equal(row.destination, recipient.address);
  assert.equal(row.relayId, 'relay-id');
  assert.equal(row.fromBlock, 777n);
  assert.deepEqual(broadcasts, [{ id: row.id, status: 'PENDING' }]);
  assert.ok(signatures.length > 0 && signatures.every((s) => s.endUserId === 'end-admin'));
  const { data } = await (await read()).json();
  assert.equal(data.primary, recipient.address);
  assert.equal(data.latest.id, row.id);
  assert.equal(data.latest.relayId, undefined);
  await db.withdrawal.update({ where: { id: row.id }, data: { status: 'CONFIRMED' } });
  nonce++;
  assert.equal((await post(await confirmation({}, other))).status, 403);
  assert.equal(broadcasts.length, 1);
});

test('lost relay response retains the reservation and a retry never resubmits', async () => {
  lostResponse = true;
  const body = await confirmation();
  const first = await post(body);
  assert.equal(first.status, 202);
  const prior = (await first.json()).data;
  assert.equal(prior.status, 'PENDING');
  const pending = (await (await read()).json()).data;
  assert.equal(pending.latest.status, 'PENDING');
  assert.deepEqual(pending.available, { pUSD: '0', 'USDC.e': '0' });
  const retry = await post(body);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).data.id, prior.id);
  assert.equal(signatures.length, 1);
  assert.equal((await post(await confirmation({ amount: '1000000' }))).status, 409);
  const rows = await current();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].relayId, null);
  assert.equal(broadcasts.length, 1);
  assert.equal(await db.ledgerEntry.count({ where: { type: 'WITHDRAW' } }), 0);
});

test('withdrawals wait for a recent redemption without permanently locking funds', async () => {
  const where = { id: 'private-round-admin' };
  const mark = (startedAt) =>
    db.predictionRoundMember.update({ where, data: { redemptionAttempt: { startedAt } } });
  const inProgress = async () => (await (await read()).json()).data.redemptionInProgress;
  await mark(Date.now());
  assert.equal(await inProgress(), true);
  const input = await confirmation();
  assert.equal((await post(input)).status, 409);
  assert.equal((await current()).length, 0);
  assert.equal(broadcasts.length, 0);
  await mark(Date.now() - 360000);
  assert.equal(await inProgress(), false);
  assert.equal((await post(input)).status, 202);
  assert.equal(broadcasts.length, 1);
  const { Prisma } = require('@prediction-club/db');
  await db.predictionRoundMember.update({ where, data: { redemptionAttempt: Prisma.DbNull } });
});

test('a deliberate re-broadcast requires a fresh proof, the original terms and an unchanged nonce', async () => {
  lostResponse = true;
  const first = await confirmation();
  const {
    data: { id },
  } = await (await post(first)).json();
  assert.equal((await post({ ...first, retry: true })).status, 409);
  const canRetry = async () => (await (await read()).json()).data.retryAvailable;
  assert.equal(await canRetry(), false);
  const future = await confirmation({ timestampMs: String(Date.now() + 120000) });
  await db.withdrawal.update({
    where: { id },
    data: { submittedAt: new Date(Date.now() - 200000) },
  });
  assert.equal((await post({ ...future, retry: true })).status, 409);
  await db.withdrawal.update({
    where: { id },
    data: { submittedAt: new Date(Date.now() - 360000) },
  });
  assert.equal(await canRetry(), true);
  const fresh = { ...(await confirmation()), retry: true };
  assert.equal((await post({ ...(await confirmation({ amount: '1' })), retry: true })).status, 409);
  nonce++;
  assert.equal(await canRetry(), false);
  assert.equal((await post(fresh)).status, 409);
  nonce--;
  assert.equal(broadcasts.length, 1);
  lostResponse = false;
  assert.equal((await post(fresh)).status, 202);
  assert.equal((await post(fresh)).status, 409);
  assert.deepEqual(
    broadcasts.map((b) => b.id),
    [id, id]
  );
  const rows = await current();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].relayId, 'relay-id');
});

test('pending pUSD withdrawal reserves buying power until the worker releases the hold', async (t) => {
  const response = await post(await confirmation());
  assert.equal(response.status, 202);
  const id = (await response.json()).data.id;
  const conditionId = hash(77);
  t.mock.method(GammaController, 'getMarket', async () => ({
    conditionId,
    version: 'v1',
    closed: false,
    acceptingOrders: true,
    outcomes: ['Yes', 'No'],
    clobTokenIds: ['1', '2'],
  }));
  const {
    maxUint256,
    toHex,
    multicall3Abi,
    encodeFunctionResult,
    decodeFunctionData,
  } = require('viem');
  t.mock.method(global, 'fetch', async (_url, { body }) => {
    const { id, method, params } = JSON.parse(body);
    assert.equal(method, 'eth_call');
    const {
      args: [calls],
    } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data });
    const result = encodeFunctionResult({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      result: calls.map(({ callData }) => {
        const selector = callData.slice(0, 10);
        const value =
          selector === '0x70a08231' ? balances.pUSD : selector === '0xdd62ed3e' ? maxUint256 : 1n;
        return { success: true, returnData: toHex(value, { size: 32 }) };
      }),
    });
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const create = () =>
    PredictionRoundController.createPredictionRound({
      clubSlug: ctx.params.slug,
      adminUserId: 'admin',
      commitAmount: '1000000',
      conditionId,
      marketId: '77',
      marketSlug: 'reserved',
      targetOutcome: 'Yes',
      targetTokenId: '1',
    });
  await assert.rejects(create(), { code: 'INSUFFICIENT_PUSD' });
  assert.equal(await db.predictionRound.count({ where: { conditionId } }), 0);
  await db.withdrawal.update({ where: { id }, data: { status: 'FAILED' } });
  assert.equal((await create()).status, 'PENDING');
});
