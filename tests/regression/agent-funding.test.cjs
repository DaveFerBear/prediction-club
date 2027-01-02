'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { afterSeed, db, ctx, hash, addr, deposits } = require('./fixtures.cjs');
const { deriveSafe } = require('@polymarket/builder-relayer-client/dist/builder/derive');
const { getContractConfig } = require('@polymarket/builder-relayer-client/dist/config');
const { POLYMARKET_CONTRACTS } = require('@prediction-club/shared/polymarket-contracts');
const { erc20Abi, keccak256, encodeEventTopics, toHex, decodeFunctionData } = require('viem');
const { LedgerController } = require('@/controllers/LedgerController');
const { fundAgentWallet } = require('@/scripts/agents/agent-funding');
const { treasuryLimits } = require('@/scripts/agents/agent-funding-config');
const {
  AGENT_OWNER_EMAIL,
  parseFundingFilters,
  resolveOwnerUser,
} = require('@/scripts/agents/shared');
const { reconcileFunding } = require('@/scripts/agents/funding-transfer');
const { fundingCommand } = require('@/scripts/agents/funding-command');
const { reservePrediction } = require('@/scripts/agents/predictor-trading');
const { orderScope } = require('../../apps/chainworker/src/controllers/scheduled-order');
const { predictorPolicy } = require('../../apps/chainworker/src/controllers/predictor-policy');
const { Prisma } = require('@prediction-club/db');
const { rmSync, writeFileSync } = require('node:fs');
const { getAddress, maxUint256 } = require('viem');
const owner = addr(10);
const safe = deriveSafe(owner, getContractConfig(137).SafeContracts.SafeFactory).toLowerCase();
const sender = addr(25);
const token = POLYMARKET_CONTRACTS.pUsd;
const where = { userId_clubId: { userId: 'admin', clubId: ctx.params.slug } };
const clubId = ctx.params.slug;
const manual = { scope: 'manual', clubId, clubSlug: clubId };
const approval = {
  clubId,
  creatorId: 'admin',
  agentUserId: 'admin',
  safe,
  scope: 'manual',
  approvedAt: '2025-01-02T00:00:00Z',
  approvedBy: 'fixture',
};
const policy = (overrides = {}) =>
  writeFileSync(
    process.env.AGENT_FUNDING_POLICY_FILE,
    JSON.stringify({ enabled: true, sender, approvals: [approval], ...overrides }),
    { mode: 0o600 }
  );
beforeEach(async () => {
  process.env.AGENT_FUNDING_POLICY_FILE = process.env.PGHOST + '/policy.json';
  process.env.AGENT_FUNDING_ORIGINS_FILE = process.env.PGHOST + '/origins.json';
  writeFileSync(
    process.env.AGENT_FUNDING_ORIGINS_FILE,
    JSON.stringify({ trustedCreatorIds: ['admin'], clubs: [{ clubId, creatorId: 'admin' }] }),
    { mode: 0o600 }
  );
  policy();
  await db.treasuryTransfer.deleteMany();
  await db.predictionFundingRequest.deleteMany();
});
const pending = async () => (await db.clubWallet.findUniqueOrThrow({ where })).pendingFunding;
afterSeed(async () => {
  await db.user.update({ where: { id: 'admin' }, data: { email: AGENT_OWNER_EMAIL } });
  await db.clubWallet.update({
    where,
    data: {
      polymarketSafeAddress: safe,
      polymarketApiKeyId: 'fixture',
      polymarketApiSecret: 'fixture',
      polymarketApiPassphrase: 'fixture',
    },
  });
});

// All external reads, signing and broadcast are simulated. Use real database
// locks, persisted checkpoints, receipt parsing and deposit idempotency.
function fixture(nonce, amount = 4000000n) {
  const signed = hash(nonce);
  const txHash = keccak256(signed);
  const block = { number: 100n, hash: hash(252) };
  const receipt = {
    status: 'success',
    transactionHash: txHash,
    blockNumber: block.number,
    blockHash: block.hash,
    from: sender,
    to: token,
    logs: [
      {
        address: token,
        transactionHash: txHash,
        blockNumber: block.number,
        blockHash: block.hash,
        removed: false,
        topics: encodeEventTopics({
          abi: erc20Abi,
          eventName: 'Transfer',
          args: { from: sender, to: safe },
        }),
        data: toHex(amount, { size: 32 }),
      },
    ],
  };
  const state = {
    balance: 1000000n,
    chainId: 137,
    owners: [owner],
    threshold: 1n,
    queued: nonce,
    nonce,
    gas: 60000n,
    maxFee: 100000000000n,
    success: true,
    transactions: [],
    posts: 0,
    lost: false,
    finalized: 100n,
  };
  const account = {
    address: sender,
    signTransaction: async (tx) => {
      state.transactions.push(tx);
      return signed;
    },
  };
  const client = {
    getChainId: async () => state.chainId,
    readContract: async ({ address, functionName, args }) => {
      if (functionName === 'allowance') return maxUint256;
      if (functionName === 'isApprovedForAll') return true;
      if (functionName === 'getThreshold') return state.threshold;
      if (functionName === 'getOwners') {
        assert.equal(address.toLowerCase(), safe);
        return state.owners;
      }
      assert.equal(address, token);
      assert.equal(functionName, 'balanceOf');
      assert.deepEqual(
        args.map((a) => a.toLowerCase()),
        [safe]
      );
      return state.balance;
    },
    simulateContract: async ({ account, address, args }) => {
      assert.equal(account, sender);
      assert.equal(address, token);
      assert.deepEqual(args, [safe, amount]);
      state.duringQuote?.();
      return { result: state.success };
    },
    estimateContractGas: async () => state.gas,
    estimateFeesPerGas: async () => ({
      maxFeePerGas: state.maxFee,
      maxPriorityFeePerGas: 30000000000n,
    }),
    getTransactionCount: async ({ address, blockTag }) => {
      assert.equal(address, sender);
      return blockTag === 'pending' ? state.queued : nonce;
    },
    getBalance: async () => 1000000000000000000n,
    getTransaction: async ({ hash }) => ({
      hash,
      from: sender,
      to: token,
      chainId: 137,
      nonce: state.nonce,
      value: 0n,
      blockHash: block.hash,
      blockNumber: block.number,
      input: state.transactions[0].data,
    }),
    sendRawTransaction: async ({ serializedTransaction }) => {
      state.posts++;
      assert.equal(serializedTransaction, signed);
      assert.deepEqual(await pending(), {
        hash: txHash,
        safe,
        sender: getAddress(sender),
        nonce,
        amount: amount.toString(),
      });
      state.balance += amount;
      if (state.lost) throw new Error('lost broadcast response');
      return txHash;
    },
    waitForTransactionReceipt: async ({ hash, checkReplacement }) => {
      assert.equal(hash, txHash);
      assert.equal(checkReplacement, false);
      return receipt;
    },
    getBlock: async ({ blockTag }) =>
      blockTag === 'finalized' ? { ...block, number: state.finalized } : block,
  };
  const execute = { mode: 'execute', account };
  const run = () => fundAgentWallet(client, manual, execute);
  const recover = () => reconcileFunding(client);
  return { state, txHash, receipt, run, recover, client, execute };
}

test('unsupported or malformed funding filters cannot widen the transfer scope', () => {
  for (const argv of [
    ['--dry-run'],
    ['--agnet=example'],
    ['--agent'],
    ['--agent='],
    ['--agent=one', '--agent=two'],
  ])
    assert.throws(() => parseFundingFilters(argv));
  assert.deepEqual(parseFundingFilters(['--club-slug=example-club']), {
    'club-slug': 'example-club',
  });
});

test('tap refuses the wrong chain, owner, nonce, failed simulation and excessive gas before signing', async () => {
  for (const patch of [
    { chainId: 1 },
    { owners: [addr(50)] },
    { threshold: 2n },
    { queued: 9 },
    { gas: 220000n },
    { maxFee: 1000000000000n },
    { success: false },
  ]) {
    const { state, run } = fixture(1);
    Object.assign(state, patch);
    await assert.rejects(run());
    assert.deepEqual(state.transactions, []);
    assert.equal(state.posts, 0);
    assert.equal(await pending(), null);
  }
});

test('a case-insensitive owner lookup cannot silently choose between two accounts', async (t) => {
  const where = { id: 'visitor' };
  await db.user.update({ where, data: { email: AGENT_OWNER_EMAIL.toUpperCase() } });
  t.after(() => db.user.update({ where, data: { email: null } }));
  await assert.rejects(resolveOwnerUser(db, AGENT_OWNER_EMAIL), /Ambiguous/);
});

test('a tap gas override may tighten the cap but cannot raise or bypass it', async (t) => {
  t.after(() => {
    delete process.env.AGENT_TAP_MAX_GAS_WEI;
  });
  const { state, run } = fixture(5);
  for (const cap of ['0', '1000000000', '50000000000000001', '1e50']) {
    process.env.AGENT_TAP_MAX_GAS_WEI = cap;
    await assert.rejects(run());
  }
  assert.deepEqual(state.transactions, []);
  assert.equal(state.posts, 0);
  assert.equal(await pending(), null);
});

test('another club with an unresolved tap transaction blocks new signatures for the same sender', async (t) => {
  const clubId = 'other-tap-wallet';
  await db.club.create({
    data: {
      id: clubId,
      slug: clubId,
      name: clubId,
      clubWallets: {
        create: {
          userId: 'admin',
          turnkeyWalletAddress: addr(87),
          turnkeyWalletAccountId: 'other',
          turnkeyDelegatedUserId: 'admin',
          turnkeyPolicyId: 'other',
          pendingFunding: { sender, hash: hash(33) },
        },
      },
    },
  });
  t.after(() => db.club.delete({ where: { id: clubId } }));
  const { state, run } = fixture(8);
  await assert.rejects(run(), /reconciliation/);
  assert.equal(state.posts, 0);
  assert.deepEqual(state.transactions, []);
  assert.equal(await pending(), null);
});

test('lost broadcast recovery consults the exact finalized transaction before a fresh balance, with one credit', async () => {
  const { state, txHash, receipt, run, recover } = fixture(2);
  state.lost = true;
  await assert.rejects(run(), /lost broadcast response/);
  assert.equal((await pending()).hash, txHash);
  state.finalized = 99n;
  await assert.rejects(recover(), /finalized/);
  state.finalized = 100n;
  state.nonce = 3;
  await assert.rejects(recover(), /finalized/);
  state.nonce = 2;
  receipt.to = POLYMARKET_CONTRACTS.usdcE;
  await assert.rejects(recover(), /finalized/);
  receipt.to = token;
  receipt.from = addr(999);
  await assert.rejects(recover(), /finalized/);
  receipt.from = sender;
  receipt.status = 'reverted';
  await assert.rejects(recover(), /finalized/);
  receipt.status = 'success';
  receipt.logs[0].removed = true;
  await assert.rejects(recover(), /finalized/);
  receipt.logs[0].removed = false;
  receipt.logs[0].data = toHex(5000000n, { size: 32 });
  await assert.rejects(recover(), { code: 'INVALID_RECEIPT' });
  receipt.logs[0].data = toHex(4000000n, { size: 32 });
  assert.equal((await pending()).hash, txHash);
  assert.equal((await deposits(txHash)).length, 0);
  assert.equal((await recover()).txHash, txHash);
  assert.equal(await pending(), null);
  assert.equal((await run()).status, 'SUFFICIENT');
  assert.equal(state.posts, 1);
  assert.equal(state.transactions.length, 1);
  const [tx] = state.transactions;
  assert.equal(tx.to, token);
  assert.equal(tx.chainId, 137);
  assert.equal(tx.nonce, 2);
  assert.equal(tx.value, 0n);
  const transfer = decodeFunctionData({ abi: erc20Abi, data: tx.data });
  assert.equal(transfer.functionName, 'transfer');
  assert.equal(transfer.args[0].toLowerCase(), safe);
  assert.equal(transfer.args[1], 4000000n);
  assert.deepEqual(
    (await deposits(txHash)).map((e) => [e.asset, e.amount]),
    [['pUSD', '4000000']]
  );
});

test('a crash immediately after deposit posting cannot duplicate a tap transfer or credit', async (t) => {
  const { state, txHash, run, recover } = fixture(3);
  const original = LedgerController.recordDeposit;
  t.mock
    .method(LedgerController, 'recordDeposit', original)
    .mock.mockImplementationOnce(async (input) => {
      await original(input);
      throw Error('crash');
    });
  await assert.rejects(run(), /crash/);
  assert.equal((await pending()).hash, txHash);
  policy({ enabled: false });
  await recover();
  assert.ok((await db.treasuryTransfer.findUniqueOrThrow({ where: { txHash } })).confirmedAt);
  assert.equal(state.posts, 1);
  assert.equal(await pending(), null);
  assert.equal((await deposits(txHash)).length, 1);
});

test('parallel funding attempts submit once and cannot race the tap nonce', async () => {
  const { state, txHash, run } = fixture(4);
  const outcomes = await Promise.allSettled([run(), run()]);
  assert.ok(outcomes.some((r) => r.status === 'fulfilled' && r.value.status === 'FUNDED'));
  for (const r of outcomes)
    if (r.status === 'rejected') assert.match(r.reason.message, /reconciliation/);
  assert.equal(state.transactions.length, 1);
  assert.equal(state.posts, 1);
  assert.equal((await deposits(txHash)).length, 1);
  assert.equal(await pending(), null);
});

test('standalone agent logs omit signed Safe requests and preserve the funding summary', (t) => {
  const { installAgentLogging, logJsonSummary } = require('@/scripts/agents/shared');
  const lines = [];
  for (const method of ['log', 'warn', 'error'])
    t.mock.method(console, method, (...args) => lines.push(args));
  installAgentLogging();
  console.log('Sig: private signature');
  console.log({ signature: 'signed request' });
  console.error('request error', { headers: 'sensitive builder headers' });
  console.warn('[agent:fund] unavailable', new Error('secret'));
  logJsonSummary('[agent:fund] Summary', { fundedCount: 1 });
  assert.deepEqual(lines, [
    ['[agent:fund] unavailable'],
    ['[agent:fund] Summary\n{\n  "fundedCount": 1\n}'],
  ]);
});

test('funding commands default to preview and reject any ambiguous execution scope', () => {
  assert.equal(fundingCommand([]).mode, 'preview');
  assert.deepEqual(fundingCommand(['--auto']), { scope: 'auto', mode: 'preview' });
  assert.deepEqual(fundingCommand(['--auto', '--execute']), { scope: 'auto', mode: 'execute' });
  assert.deepEqual(fundingCommand(['--reconcile']), { scope: 'reconcile' });
  for (const args of [
    ['--execute'],
    ['--auto', '--agent=foo'],
    ['--execute', '--reconcile'],
    ['--auto', '--auto'],
    ['--auto', '--dry-run', '--execute'],
    ['--execute', '--agent=foo', '--execute'],
  ])
    assert.throws(() => fundingCommand(args));
});

test('manual and auto scopes, creator, club ID, admin, signing identity and actual wallet are independently required', async (t) => {
  const { run, state, client, execute } = fixture(60);
  const request = (patch, op = execute) => fundAgentWallet(client, { ...manual, ...patch }, op);
  await assert.rejects(request({ scope: 'auto', predictionId: 'invented' }), {
    code: 'FUNDING_NOT_APPROVED',
  });
  await assert.rejects(request({ clubId: 'new-id-same-slug' }), { code: 'FUNDING_NOT_APPROVED' });
  await assert.rejects(request({}, { ...execute, mode: 'typo' }));
  await assert.rejects(
    request({}, { ...execute, account: { ...execute.account, address: addr(999) } })
  );
  policy({ approvals: [] });
  await assert.rejects(run(), { code: 'FUNDING_NOT_APPROVED' });
  policy({ approvals: [{ ...approval, safe: addr(21) }] });
  await assert.rejects(run(), /destination/);
  policy({ approvals: [{ ...approval, agentUserId: 'member' }] });
  await assert.rejects(run(), /identity/);
  policy();
  const setCreator = (createdByUserId) =>
    db.club.update({ where: { id: clubId }, data: { createdByUserId } });
  t.after(() => setCreator('admin'));
  await setCreator('visitor');
  await assert.rejects(run(), /destination/);
  await setCreator('admin');
  const setRole = (role) =>
    db.clubMember.update({ where: { clubId_userId: { clubId, userId: 'admin' } }, data: { role } });
  t.after(() => setRole('ADMIN'));
  await setRole('MEMBER');
  await assert.rejects(run());
  await setRole('ADMIN');
  state.duringQuote = () => policy({ enabled: false });
  await assert.rejects(run(), { code: 'FUNDING_DISABLED' });
  assert.deepEqual(state.transactions, []);
  assert.equal(state.posts, 0);
  assert.equal(await db.treasuryTransfer.count(), 0);
});

const {
  predictionId,
  marketSnapshot,
  rulesDigest,
} = require('@prediction-club/shared/predictions');
const { enqueuePredictionFunding } = require('@/lib/prediction-funding-intake');
async function autoFixture(t, nonce) {
  policy({ approvals: [{ ...approval, scope: 'auto' }] });
  process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED = 'true';
  t.after(() => {
    delete process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED;
  });
  const now = Date.now();
  const posted = now - 60_000;
  const source = {
    authorId: '42',
    handle: 'example',
    postId: String((BigInt(posted) - 1288834974657n) << 22n),
    postedAt: new Date(posted).toISOString(),
  };
  await db.xAccount.upsert({
    where: { handle: source.handle },
    update: {},
    create: { handle: source.handle, authorId: '42', clubId, status: 'ACTIVE' },
  });
  const conditionId = hash(531);
  const market = {
    id: '17',
    slug: 'will-it-ship-today',
    conditionId,
    version: 'v1',
    active: true,
    closed: false,
    acceptingOrders: true,
    question: 'Will it ship today?',
    description: 'Resolves Yes if it ships by the deadline.',
    startDate: new Date(posted - 1000).toISOString(),
    endDate: new Date(now + 3_600_000).toISOString(),
    outcomes: ['Yes', 'No'],
    clobTokenIds: ['21', '22'],
  };
  const payload = {
    source,
    clubSlug: clubId,
    marketId: '17',
    outcome: 'Yes',
    matchKind: 'direct',
    forecast: 'It ships today.',
    rationale: 'The forecast matches the deadline.',
    rulesDigest: rulesDigest(marketSnapshot(market, source.postedAt)),
  };
  const id = predictionId(payload);
  const enqueue = () => enqueuePredictionFunding(clubId, payload, market.endDate);
  assert.equal(await enqueue(), 'recorded');
  t.mock.method(global, 'fetch', async (url) => {
    if (url === 'https://polymarket.com/api/geoblock')
      return Response.json({ blocked: false, country: 'FR' });
    if (url === 'https://gamma-api.polymarket.com/markets/17') return Response.json(market);
    if (url === 'https://clob.polymarket.com/clob-markets/' + conditionId)
      return Response.json({
        c: conditionId,
        v: 'v1',
        ao: true,
        t: [
          { t: '21', o: 'Yes' },
          { t: '22', o: 'No' },
        ],
        fd: { r: 0.03, e: 1, to: true },
      });
    assert.equal(url, 'https://clob.polymarket.com/book?token_id=21');
    return Response.json({ market: conditionId, asset_id: '21', asks: [{ price: 0.5, size: 3 }] });
  });
  const data = fixture(nonce, 600_000n);
  // 1.50 on-chain minus the fixture's 1.00 pending buy = 0.50 available.
  data.state.balance = 1_500_000n;
  const intent = { scope: 'auto', clubId, predictionId: id };
  const processRequest = (mode = data.execute) => fundAgentWallet(data.client, intent, mode);
  const request = () => db.predictionFundingRequest.findUniqueOrThrow({ where: { id } });
  return { ...data, id, processRequest, enqueue, request, market };
}

test('new funding approval skips older posts and queued requests without signing or processing', async (t) => {
  const { id, processRequest, request, state, reserve } = await tradingFixture(t, 65);
  const { payload } = await request();
  const posted = Date.parse(payload.source.postedAt);
  const approveAt = (ms) =>
    policy({ approvals: [{ ...approval, scope: 'auto', approvedAt: new Date(ms).toISOString() }] });
  const update = (data) => db.predictionFundingRequest.update({ where: { id }, data });
  const skipped = async () => {
    const before = await request();
    assert.equal(before.processedAt, null);
    assert.equal((await processRequest({ mode: 'preview' })).status, 'SKIPPED');
    assert.equal((await processRequest()).status, 'SKIPPED');
    assert.deepEqual(await request(), before);
    await assert.rejects(reserve(), /predates approval/);
  };

  // The web request arrived after approval, but the source is one millisecond too old.
  approveAt(posted + 1);
  await skipped();
  await update({
    payload: {
      ...payload,
      source: { ...payload.source, postedAt: new Date(posted + 1).toISOString() },
    },
  });
  await assert.rejects(processRequest(), /Invalid funding prediction lifetime/);

  // Check creation time independently, including a small source clock skew.
  approveAt(posted);
  await update({ payload, createdAt: new Date(posted - 1) });
  await skipped();
  await update({ createdAt: new Date(posted) });
  assert.equal((await processRequest({ mode: 'preview' })).status, 'PREVIEW');
  assert.deepEqual(state.transactions, []);
  assert.equal(state.posts, 0);
  assert.equal(await db.treasuryTransfer.count(), 0);
  assert.equal((await request()).processedAt, null);
});

test('auto dry run, competing workers and delivery retries produce just the shortfall once', async (t) => {
  const { id, processRequest, request, enqueue, state, txHash } = await autoFixture(t, 62);
  const before = await db.predictionRound.count();
  assert.deepEqual(await processRequest({ mode: 'preview' }), {
    status: 'PREVIEW',
    clubId,
    safeAddress: safe,
    amount: 600_000n,
  });
  assert.equal(state.transactions.length, 0);
  assert.equal((await request()).processedAt, null);
  assert.equal(await db.treasuryTransfer.count(), 0);
  const results = await Promise.all([processRequest(), processRequest()]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['FUNDED', 'PROCESSED']);
  assert.equal(await enqueue(), 'recorded');
  assert.equal((await processRequest()).status, 'PROCESSED');
  assert.equal(state.posts, 1);
  assert.equal(state.transactions.length, 1);
  const saved = await db.treasuryTransfer.findUniqueOrThrow({ where: { predictionId: id } });
  assert.equal(saved.amount, 600_000n);
  assert.equal(saved.approvedBy, 'fixture');
  assert.ok(saved.confirmedAt);
  assert.equal((await deposits(txHash)).length, 1);
  assert.equal(await db.predictionRound.count(), before);
});

test('pending withdrawal blocks an automatic top-up, enough available funds finish without a transfer', async (t) => {
  const { processRequest, state, request } = await autoFixture(t, 63);
  const wallet = await db.clubWallet.findUniqueOrThrow({ where });
  await db.withdrawal.create({
    data: {
      id: hash(941),
      clubWalletId: wallet.id,
      safeAddress: safe,
      destination: addr(9),
      asset: 'pUSD',
      amount: '400000',
      nonce: '6',
      fromBlock: '1',
    },
  });
  await assert.rejects(processRequest(), /awaiting confirmation/);
  assert.equal((await request()).processedAt, null);
  await db.withdrawal.update({ where: { id: hash(941) }, data: { status: 'FAILED' } });
  state.balance = 2_100_000n;
  assert.equal((await processRequest()).status, 'SUFFICIENT');
  assert.ok((await request()).processedAt);
  assert.equal(state.transactions.length, 0);
  assert.equal(await db.treasuryTransfer.count(), 0);
});

test('approval revocation stops queued work and cannot stop recovery of an already sent transfer', async (t) => {
  const { processRequest, state, recover, request } = await autoFixture(t, 64);
  policy({ approvals: [] });
  await assert.rejects(processRequest(), { code: 'FUNDING_NOT_APPROVED' });
  assert.equal(state.transactions.length, 0);
  policy({ approvals: [{ ...approval, scope: 'auto' }] });
  state.lost = true;
  await assert.rejects(processRequest(), /lost broadcast/);
  assert.ok((await request()).processedAt);
  policy({ enabled: false });
  assert.equal((await recover()).status, 'FUNDED');
  assert.equal(await pending(), null);
  assert.equal(state.posts, 1);
  assert.equal(state.transactions.length, 1);
});

test('daily and monthly treasury limits and per-club limit include prior reservations', async (t) => {
  const { run, state } = fixture(70);
  const today = new Date();
  const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const record = (day, i, target) => ({
    txHash: hash(3000 + i),
    walletId: 'w' + i,
    clubId: target,
    agentUserId: 'admin',
    safe,
    sender,
    amount: 5_000_000n,
    approvedAt: new Date(approval.approvedAt),
    approvedBy: 'fixture',
    reservedAt: day,
    confirmedAt: day,
  });
  await db.treasuryTransfer.create({ data: record(today, 0, clubId) });
  await assert.rejects(run(), /Club funding limit/);
  await db.treasuryTransfer.deleteMany();
  await db.treasuryTransfer.createMany({
    data: Array.from({ length: 4 }, (_, i) => record(today, i, 'club' + i)),
  });
  await assert.rejects(run(), /Treasury funding limit/);
  await db.treasuryTransfer.deleteMany();
  await db.treasuryTransfer.createMany({
    data: Array.from({ length: 60 }, (_, i) => record(first, i, 'club' + i)),
  });
  await assert.rejects(run(), /Treasury funding limit/);
  assert.equal(state.transactions.length, 0);
  assert.equal(state.posts, 0);
});

// Keep the earlier ordinary hold in the balance calculation, but outside the
// daily window. The ordinary member stays active and must never be enrolled.
async function tradingFixture(t, nonce) {
  const data = await autoFixture(t, nonce);
  const { id, client, state } = data;
  const enabledAt = new Date(Date.now() - 90_000).toISOString();
  const wallet = await db.clubWallet.update({
    where,
    data: {
      provisionedAt: new Date(Date.now() - 120_000),
      turnkeyDelegatedUserId: 'end-admin',
    },
  });
  await db.club.update({ where: { id: clubId }, data: { isPublic: true } });
  await db.predictionRound.update({
    where: { id: 'private-round' },
    data: { createdAt: new Date(Date.now() - 86_400_000) },
  });
  const pin = {
    clubId,
    creatorId: 'admin',
    agentUserId: 'admin',
    slug: clubId,
    authorId: '42',
    handle: 'example',
    safe: getAddress(safe),
    owner: getAddress(owner),
    walletId: wallet.id,
  };
  process.env.PREDICTOR_TRADING_POLICY_FILE = process.env.PGHOST + '/predictor-trading.json';
  const tradingPolicy = (overrides = {}) =>
    writeFileSync(
      process.env.PREDICTOR_TRADING_POLICY_FILE,
      JSON.stringify({ enabled: true, enabledAt, clubs: [pin], ...overrides }),
      { mode: 0o600 }
    );
  tradingPolicy();
  t.after(async () => {
    delete process.env.PREDICTOR_TRADING_POLICY_FILE;
    delete process.env.AGENT_TAP_PRIVATE_KEY;
    await db.ledgerEntry.deleteMany({ where: { predictionRoundId: { startsWith: 'predictor:' } } });
    await db.predictionRound.deleteMany({ where: { id: { startsWith: 'predictor:' } } });
    await db.clubWallet.update({ where, data: { pendingFunding: Prisma.DbNull } });
  });
  const reserve = (mode = 'execute', prediction = id) =>
    reservePrediction(client, prediction, mode);
  const sufficient = async () => {
    state.balance = 2_100_000n;
    assert.equal((await data.processRequest()).status, 'SUFFICIENT');
    assert.equal(await db.treasuryTransfer.count(), 0);
  };
  return { ...data, reserve, sufficient, tradingPolicy, pin, wallet };
}

test('Predictor trading policy caps the pilot at 22 distinct clubs and excludes existing strategies', async (t) => {
  const { tradingPolicy, pin } = await tradingFixture(t, 80);
  const clubs = Array.from({ length: 22 }, (_, i) => ({
    ...pin,
    clubId: 'c-' + i,
    walletId: 'w-' + i,
    authorId: String(100 + i),
    handle: 'user' + i,
    slug: 'club-' + i,
    safe: getAddress(addr(1000 + i)),
    owner: getAddress(addr(2000 + i)),
  }));
  tradingPolicy({ clubs });
  assert.equal(predictorPolicy().clubs.length, 22);
  for (const badClubs of [
    [...clubs, pin],
    [{ ...pin, slug: 'openai-predicts' }],
    [pin, { ...clubs[0], safe: pin.safe.toLowerCase() }],
    [pin, { ...clubs[0], agentUserId: 'member' }],
  ]) {
    tradingPolicy({ clubs: badClubs });
    assert.throws(predictorPolicy);
  }
});

test('Predictor preview is inert and competing keyless reservations commit only the agent once', async (t) => {
  const { id, reserve, sufficient, wallet, state, enqueue } = await tradingFixture(t, 81);
  await sufficient();
  assert.equal((await reserve('preview')).status, 'PREVIEW');
  assert.equal(await db.predictionRound.count({ where: { id } }), 0);
  assert.equal(await db.ledgerEntry.count({ where: { predictionRoundId: id } }), 0);
  const results = await Promise.all([reserve(), reserve()]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['RESERVED', 'SKIPPED']);
  assert.equal(await enqueue(), 'recorded');
  assert.equal((await reserve()).status, 'SKIPPED');
  const round = await db.predictionRound.findUniqueOrThrow({
    where: { id },
    include: { members: true, ledgerEntries: true },
  });
  assert.equal(round.status, 'PENDING');
  assert.equal(round.createdByUserId, 'admin');
  assert.equal(round.stakeTotal, '1100000');
  assert.equal(round.marketSlug, 'will-it-ship-today');
  assert.equal(round.targetTokenId, '21');
  assert.equal(round.targetOutcome, 'Yes');
  assert.deepEqual(
    round.members.map((m) => [m.userId, m.commitAmount]),
    [['admin', '1100000']]
  );
  assert.equal(round.ledgerEntries.length, 1);
  const [hold] = round.ledgerEntries;
  assert.equal(hold.userId, 'admin');
  assert.equal(hold.clubWalletId, wallet.id);
  assert.equal(hold.safeAddress.toLowerCase(), safe);
  assert.equal(hold.type, 'COMMIT');
  assert.equal(hold.asset, 'pUSD');
  assert.equal(hold.amount, '-1100000');
  assert.deepEqual(hold.metadata, { source: 'predictor-agent', protocol: 'v1', predictionId: id });
  assert.equal(state.posts, 0);
  assert.deepEqual(state.transactions, []);
});

test('Predictor requires separate current funding and trading grants, a keyless worker and fresh evidence', async (t) => {
  const { id, sufficient, reserve, tradingPolicy, pin, state, request } = await tradingFixture(
    t,
    82
  );
  await sufficient();
  for (const patch of [
    { enabled: false },
    { clubs: [] },
    { clubs: [{ ...pin, safe: getAddress(addr(9)) }] },
    { clubs: [{ ...pin, walletId: 'replaced' }] },
    { clubs: [{ ...pin, authorId: '43' }] },
    // The request itself is new, but the source post predates trading.
    { enabledAt: new Date(Date.now() - 30_000).toISOString() },
  ]) {
    tradingPolicy(patch);
    await assert.rejects(reserve());
  }
  tradingPolicy();
  const { createdAt } = await request();
  const setCreation = (stamp) =>
    db.predictionFundingRequest.update({
      where: { id },
      data: { createdAt: stamp },
    });
  await setCreation(new Date(Date.now() - 100_000));
  await assert.rejects(reserve());
  await setCreation(createdAt);
  policy({ approvals: [] });
  await assert.rejects(reserve());
  policy({ approvals: [{ ...approval, scope: 'auto' }] });
  process.env.AGENT_TAP_PRIVATE_KEY = 'not-a-treasury-process';
  await assert.rejects(reserve());
  delete process.env.AGENT_TAP_PRIVATE_KEY;
  state.owners = [addr(199)];
  await assert.rejects(reserve());
  state.owners = [owner];
  state.balance -= 1n;
  await assert.rejects(reserve());
  assert.equal(await db.predictionRound.count({ where: { id } }), 0);
  state.balance += 1n;
  assert.equal((await reserve('preview')).status, 'PREVIEW');
});

test('Predictor waits for funding processing and the matching finalized receipt even after the balance changes', async (t) => {
  const { id, reserve, state, processRequest, recover, request } = await tradingFixture(t, 83);
  state.balance = 2_100_000n;
  await assert.rejects(reserve());
  state.balance = 1_500_000n;
  state.lost = true;
  await assert.rejects(processRequest(), /lost broadcast/);
  assert.ok((await request()).processedAt);
  assert.equal(state.balance, 2_100_000n);
  await assert.rejects(reserve());
  await recover();
  const transfer = await db.treasuryTransfer.findUniqueOrThrow({ where: { predictionId: id } });
  assert.ok(transfer.confirmedAt);
  const patch = (data) => db.treasuryTransfer.update({ where: { predictionId: id }, data });
  await patch({ confirmedAt: null });
  await assert.rejects(reserve());
  await patch({ confirmedAt: transfer.confirmedAt, walletId: 'different-wallet' });
  await assert.rejects(reserve());
  assert.equal(await db.predictionRound.count({ where: { id } }), 0);
  await patch({ walletId: transfer.walletId });
  assert.equal((await reserve()).status, 'RESERVED');
  assert.equal(state.posts, 1);
});

test('a cancelled Predictor attempt still consumes the club UTC day for a distinct fresh request', async (t) => {
  const { id, reserve, sufficient, request, market, state } = await tradingFixture(t, 84);
  await sufficient();
  assert.equal((await reserve()).status, 'RESERVED');
  await db.predictionRound.update({ where: { id }, data: { status: 'CANCELLED' } });
  const { payload } = await request();
  // A second post during the same millisecond has a different snowflake.
  payload.source.postId = String(BigInt(payload.source.postId) + 1n);
  assert.equal(await enqueuePredictionFunding(clubId, payload, market.endDate), 'recorded');
  const nextId = predictionId(payload);
  assert.notEqual(id, nextId);
  await db.predictionFundingRequest.update({
    where: { id: nextId },
    data: { processedAt: new Date() },
  });
  state.balance = 4_000_000n;
  assert.equal((await reserve('execute', nextId)).status, 'SKIPPED');
  assert.equal(await db.predictionRound.count({ where: { id: nextId } }), 0);
  assert.equal(await db.ledgerEntry.count({ where: { predictionRoundId: nextId } }), 0);
});

// A 1.10 pUSD attempt fits 18 times in the daily budget and 272 in the monthly
// budget. Past clubs still count after they are removed from the trading policy.
for (const [period, attempts, nonce] of [
  ['UTC day', 18, 86],
  ['UTC calendar month', 272, 87],
]) {
  test(`Predictor caps trades across clubs by ${period}, including cancelled and released attempts`, async (t) => {
    const { id, reserve, sufficient } = await tradingFixture(t, nonce);
    await sufficient();
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    if (period === 'UTC calendar month') {
      // On the first day both windows coincide. Isolate the monthly ceiling
      // in this test process so the daily ceiling cannot mask a regression.
      if (start.getUTCDate() === 1) {
        const { day } = treasuryLimits;
        t.after(() => {
          treasuryLimits.day = day;
        });
        treasuryLimits.day = treasuryLimits.month + treasuryLimits.auto;
      }
      start.setUTCDate(1);
    }
    const former = 'former-predictor-club';
    await db.club.create({ data: { id: former, slug: former, name: former } });
    t.after(() => db.club.delete({ where: { id: former } }));
    const attempt = {
      clubId: former,
      createdByUserId: 'admin',
      conditionId: 'past',
      marketId: 'past',
      marketSlug: 'past',
      targetOutcome: 'Yes',
      targetTokenId: '1',
      createdAt: start,
      stakeTotal: '1100000',
      status: 'SETTLED',
    };
    await db.predictionRound.createMany({
      data: [
        { ...attempt, id: 'ordinary-round' },
        ...Array.from({ length: attempts - 2 }, (_, i) => ({
          ...attempt,
          id: 'predictor:past-' + i,
        })),
        { ...attempt, id: 'predictor:cancelled', status: 'CANCELLED' },
      ],
    });
    const released = 'predictor:released';
    await db.predictionRound.create({
      data: {
        ...attempt,
        id: released,
        createdAt: new Date(start.getTime() - 1),
        stakeTotal: '0',
        members: {
          create: { userId: 'admin', orderStatus: 'RELEASED', commitAmount: '0', settledAt: start },
        },
      },
    });
    assert.equal((await reserve('preview')).status, 'PREVIEW');
    // Moving just the released attempt over the boundary must consume the
    // last slot even though its current stake and outstanding hold are zero.
    await db.predictionRound.update({ where: { id: released }, data: { createdAt: start } });
    assert.equal((await reserve()).status, 'SKIPPED');
    assert.equal(await db.predictionRound.count({ where: { id } }), 0);
    assert.equal(await db.ledgerEntry.count({ where: { predictionRoundId: id } }), 0);
    assert.equal(await db.treasuryTransfer.count(), 0);
  });
}

test('Chainworker refuses a revoked Predictor pin or stripped marker at release and before signing', async (t) => {
  const { id, reserve, sufficient, wallet, pin, tradingPolicy, request, market } =
    await tradingFixture(t, 85);
  await sufficient();
  assert.equal((await reserve()).status, 'RESERVED');
  const round = await db.predictionRound.findUniqueOrThrow({ where: { id } });
  const member = {
    ...(await db.predictionRoundMember.findFirstOrThrow({
      where: { predictionRoundId: id },
      include: { user: true },
    })),
    clubWallet: wallet,
  };
  const scope = () => orderScope(db, round, member);
  const claim = () => db.$transaction((tx) => orderScope(tx, round, member));
  const expected = { scheduled: true, expectedProtocol: 'v1' };
  // A locked claim must follow a successful market check for this attempt.
  await assert.rejects(claim());
  assert.deepEqual(await scope(), expected);
  assert.deepEqual(await claim(), expected);
  const description = market.description;
  market.description = 'Changed settlement rules';
  await assert.rejects(scope());
  market.description = description;
  const { payload } = await request();
  const replace = (value) =>
    db.predictionFundingRequest.update({ where: { id }, data: { payload: value } });
  await scope();
  await replace({ ...payload, rationale: 'Edited between pre-sign and submission' });
  await assert.rejects(claim());
  await replace(payload);
  await scope();
  tradingPolicy({ clubs: [{ ...pin, owner: getAddress(addr(11)) }] });
  await assert.rejects(claim());
  await assert.rejects(scope());
  tradingPolicy();
  await scope();
  await db.ledgerEntry.updateMany({
    where: { predictionRoundId: id, type: 'COMMIT' },
    data: { metadata: Prisma.DbNull },
  });
  await assert.rejects(claim());
  await assert.rejects(scope());
});

test('first-match Predictor funding, reservation and Chainworker require a current secondary author and pinned wallet', async (t) => {
  const { id, reserve, wallet, pin, tradingPolicy, processRequest, request, state } =
    await tradingFixture(t, 89);
  const pilot = {
    ...pin,
    clubId: 'pilot',
    slug: 'pilot',
    walletId: 'pilot-wallet',
    safe: addr(501),
    owner: addr(502),
    authorId: '44',
    handle: 'pilot',
  };
  tradingPolicy({ clubs: [pilot] });
  policy({ approvals: [{ ...approval, clubId: pilot.clubId, safe: pilot.safe, scope: 'auto' }] });
  writeFileSync(
    process.env.AGENT_FUNDING_ORIGINS_FILE,
    JSON.stringify({
      trustedCreatorIds: ['admin'],
      clubs: [clubId, pilot.clubId].map((id) => ({ clubId: id, creatorId: 'admin' })),
    })
  );
  const file = process.env.PGHOST + '/first-match.json';
  t.after(() => rmSync(file, { force: true }));
  const enabledAt = new Date(Date.now() - 80_000).toISOString();
  const afterPost = new Date(Date.now() - 10_000).toISOString();
  const group = {
    ...pin,
    authorId: '43',
    handle: 'other',
    extraAuthors: [{ authorId: pin.authorId, handle: pin.handle }],
  };
  const publish = (patch = {}, since = enabledAt) =>
    writeFileSync(
      file,
      JSON.stringify({
        enabledAt: since,
        agentUserId: pin.agentUserId,
        clubs: [{ ...group, ...patch }],
      }),
      { mode: 0o600 }
    );

  await assert.rejects(processRequest(), { code: 'FUNDING_NOT_APPROVED' });
  publish({}, afterPost);
  assert.equal((await processRequest()).status, 'SKIPPED');
  assert.equal((await request()).processedAt, null);
  publish({ walletId: 'wrong-wallet' });
  await assert.rejects(processRequest(), /Invalid funding destination/);
  publish({ extraAuthors: [] });
  await assert.rejects(processRequest(), /Unapproved first-match author/);
  publish();
  state.duringQuote = () => publish({ extraAuthors: [] });
  await assert.rejects(processRequest(), /Funding approval changed/);
  assert.equal(state.transactions.length, 0);
  delete state.duringQuote;

  publish();
  assert.equal((await processRequest()).status, 'FUNDED');
  const transfer = await db.treasuryTransfer.findUniqueOrThrow({ where: { predictionId: id } });
  assert.equal(transfer.approvedBy, 'first-match');
  assert.equal(transfer.approvedAt.toISOString(), enabledAt);
  assert.equal(transfer.amount, 600_000n);
  publish({}, afterPost);
  await assert.rejects(reserve());
  publish({ extraAuthors: [] });
  await assert.rejects(reserve());
  publish();
  assert.equal((await reserve()).status, 'RESERVED');
  assert.equal((await reserve()).status, 'SKIPPED');
  assert.equal(state.posts, 1);
  const round = await db.predictionRound.findUniqueOrThrow({ where: { id } });
  const member = {
    ...(await db.predictionRoundMember.findFirstOrThrow({
      where: { predictionRoundId: id },
      include: { user: true },
    })),
    clubWallet: wallet,
  };
  const scope = () => orderScope(db, round, member);
  const claim = () => db.$transaction((tx) => orderScope(tx, round, member));
  assert.deepEqual(await scope(), { scheduled: true, expectedProtocol: 'v1' });
  assert.deepEqual(await claim(), { scheduled: true, expectedProtocol: 'v1' });
  await scope();
  publish({}, afterPost);
  await assert.rejects(claim());
  await assert.rejects(scope());
  publish({ extraAuthors: [] });
  await assert.rejects(scope());
  publish();
  // An unrelated active group member must not stand in for a now-disabled source.
  await db.xAccount.create({
    data: { clubId, authorId: group.authorId, handle: group.handle, status: 'ACTIVE' },
  });
  await db.xAccount.update({ where: { authorId: pin.authorId }, data: { status: 'DISABLED' } });
  await assert.rejects(scope());
});
