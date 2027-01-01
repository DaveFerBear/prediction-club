'use strict';
// Fail closed even when invoked directly from a checkout with real credentials.
const assert = require('node:assert/strict');
const { before, after } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const dir = process.env.PGHOST;
const database = path.basename(process.argv[1]).replace(/(?:\.test)?\.cjs$/, '');
assert.match(dir || '', /^\/(?:private\/)?tmp\/pc-qa\.[a-zA-Z0-9_]+$/, 'Run yarn test:regression');
assert.ok(fs.existsSync(path.join(dir, 'pg/PG_VERSION')));
assert.match(database, /^[a-zA-Z0-9_-]+$/);
process.env.DATABASE_URL =
  'postgresql://fixture@localhost/' + database + '?host=' + encodeURIComponent(dir);
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const dest = Array.isArray(args[0]) ? args[0][0] : args[0];
  assert.equal(
    typeof dest === 'string' ? dest : dest?.path,
    dir + '/.s.PGSQL.5432',
    'Non-fixture connection blocked'
  );
  return connect.apply(this, args);
};
process.env.APP_SESSION_SECRET = require('node:crypto').randomBytes(32).toString('hex');
process.env.POLYGON_RPC_URL = 'https://rpc.invalid';
global.fetch = async () => {
  throw Error('Unexpected HTTP request');
};
const { prisma: db } = require('@prediction-club/db');
const {
  ChainWorkerDBController: worker,
} = require('../../apps/chainworker/src/controllers/ChainWorkerDBController');
const { createAppSessionToken } = require('@/lib/app-session');
const { NextRequest } = require('next/server');
const { encodeFunctionData, erc20Abi, encodeEventTopics, toHex } = require('viem');
const { getPusdTokenAddress } = require('@/lib/polymarket');
const depositRoute = require('@/app/api/clubs/[slug]/wallet/deposit/route');
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const hash = (n) => '0x' + n.toString(16).padStart(64, '0');
const ctx = { params: { slug: 'private-fixture' } };
const users = ['admin', 'member', 'visitor'];
const clubId = ctx.params.slug;
// Node 22 runs top-level before hooks concurrently. Register any dependent
// setup here so it cannot race the fixture inserts.
const extensions = [];
function afterSeed(fn) {
  extensions.push(fn);
}
before(async () => {
  assert.equal(await db.club.count(), 0, 'Requires a brand-new fixture database');
  if (database === 'seed') return; // Exercise the demo seed on an empty fixture.
  await db.user.createMany({
    data: users.map((id, i) => ({
      id,
      walletAddress: addr(i + 1),
      turnkeySubOrgId: 'org-' + id,
      turnkeyEndUserId: 'end-' + id,
    })),
  });
  await db.club.create({
    data: {
      id: clubId,
      slug: clubId,
      name: 'Fixture',
      isPublic: false,
      createdByUserId: 'admin',
      members: { create: [{ userId: 'admin', role: 'ADMIN' }, { userId: 'member' }] },
    },
  });
  await db.clubWallet.createMany({
    data: users.slice(0, 2).map((userId, i) => ({
      userId,
      clubId,
      turnkeyWalletAddress: addr(10 + i),
      polymarketSafeAddress: addr(20 + i),
      turnkeyWalletAccountId: userId,
      turnkeyDelegatedUserId: userId,
      turnkeyPolicyId: userId,
      provisioningStatus: 'READY',
    })),
  });
  // This historical hold predates creator attribution. It affects the balance
  // but is not a pending order by the agent in the Predictor trading tests.
  await round('private-round', 'PENDING', { createdByUserId: null });
  for (const setup of extensions) await setup();
});
after(async () => db.$disconnect());

function request(userId, method = 'GET', body, suffix = '') {
  const headers = {};
  if (userId) {
    headers.cookie =
      'pc_session=' +
      createAppSessionToken({
        userId,
        turnkeySubOrgId: 'org-' + userId,
        turnkeyEndUserId: 'end-' + userId,
      });
  }
  return new NextRequest('https://fixture.invalid/api/clubs/' + clubId + suffix, {
    method,
    headers,
    body: body && JSON.stringify(body),
  });
}

async function round(id, status, options = {}) {
  const {
    club = clubId,
    createdByUserId = 'admin',
    userIds = ['admin'],
    asset = 'pUSD',
    time = new Date(),
    paid = '0',
  } = options;
  const clubWallets = await db.clubWallet.findMany({
    where: { clubId: club, userId: { in: userIds } },
    select: { id: true, userId: true },
  });
  return db.predictionRound.create({
    data: {
      id,
      clubId: club,
      createdByUserId,
      status,
      conditionId: 'cond-' + id,
      marketId: id,
      marketSlug: id,
      stakeTotal: String(1000000 * userIds.length),
      targetOutcome: 'Yes',
      targetTokenId: '1',
      createdAt: time,
      settledAt: status === 'SETTLED' ? time : null,
      members: {
        create: userIds.map((userId) => ({
          id: id + '-' + userId,
          userId,
          commitAmount: '1000000',
          payoutAmount: paid,
          pnlAmount: status === 'SETTLED' ? String(Number(paid) - 1000000) : '0',
          settledAt: status === 'SETTLED' ? time : null,
        })),
      },
      ledgerEntries: {
        create: userIds.map((userId, i) => ({
          clubId: club,
          userId,
          clubWalletId: clubWallets.find((w) => w.userId === userId)?.id,
          safeAddress: addr(20 + i),
          type: 'COMMIT',
          asset,
          amount: '-1000000',
          createdAt: time,
        })),
      },
    },
  });
}
const entries = (id, type) => db.ledgerEntry.findMany({ where: { predictionRoundId: id, type } });
const deposits = (txHash) => db.ledgerEntry.findMany({ where: { type: 'DEPOSIT', txHash } });
const post = (txHash, user = 'admin', amount = '1000000') =>
  depositRoute.POST(request(user, 'POST', { txHash, amount }, '/wallet/deposit'), ctx);

function fakeTransfer(
  t,
  txHash,
  {
    parallel = false,
    to = addr(20),
    amount = 1000000n,
    reverted = false,
    noTransfer = false,
    eventAmount = amount,
  } = {}
) {
  const input = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] });
  let arrivals = 0;
  const gate = Promise.withResolvers();
  t.mock.method(global, 'fetch', async (url, init) => {
    assert.equal(new URL(url).origin, 'https://rpc.invalid');
    const { id, method, params } = JSON.parse(init.body);
    assert.equal(params[0], txHash);
    let result;
    if (method === 'eth_getTransactionByHash') {
      arrivals++;
      // Hold the first verification until both requests can observe the original ledger.
      // The timeout allows future serialized implementations to finish as well.
      if (parallel && arrivals === 1) {
        const timer = setTimeout(gate.resolve, 1200);
        await gate.promise;
        clearTimeout(timer);
      } else gate.resolve();
      result = {
        hash: txHash,
        input,
        to: getPusdTokenAddress(),
        from: addr(1),
        value: '0x0',
        type: '0x2',
      };
    } else {
      assert.equal(method, 'eth_getTransactionReceipt');
      result = {
        transactionHash: txHash,
        status: reverted ? '0x0' : '0x1',
        from: addr(1),
        to: getPusdTokenAddress(),
        logs:
          noTransfer || reverted
            ? []
            : [
                {
                  address: getPusdTokenAddress(),
                  topics: encodeEventTopics({
                    abi: erc20Abi,
                    eventName: 'Transfer',
                    args: { from: addr(1), to },
                  }),
                  data: toHex(eventAmount, { size: 32 }),
                  transactionHash: txHash,
                  removed: false,
                },
              ],
        type: '0x2',
        blockNumber: '0x1',
      };
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  return () => arrivals;
}
module.exports = {
  afterSeed,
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
};
