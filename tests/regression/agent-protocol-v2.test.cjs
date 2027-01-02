'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decodeFunctionData, encodeFunctionResult, multicall3Abi, toHex } = require('viem');

// No real database, AI, Polygon, or trading credentials for these checks.
globalThis.prisma = {};
process.env.DATABASE_URL = 'invalid';
process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED = 'true';
process.env.POLYGON_RPC_URL = 'https://rpc.invalid';
delete process.env.POLYMARKET_BUILDER_CODE;
const {
  GammaController,
  matchesCtfOrder,
  matchesScheduledOrder,
  v2MarketAssets,
} = require('@/controllers/GammaController');
const { PredictionRoundController } = require('@/controllers/PredictionRoundController');
const { ClubWalletController } = require('@/controllers/ClubWalletController');
const { candidateSearch, chooseMarketAndOutcomeWithLlm } = require('@/scripts/agents/run-agent');
const { agents } = require('@/scripts/agents/agents.json');
const {
  executableCandidates,
  marketMatchesQuery,
} = require('@/scripts/agents/agent-market-window');
const { scheduledBuyPrices, assertBuyBudget } = require('@/lib/order-fees');
const { scheduledBudget } = require('@/lib/agent-orders');

const conditionId = '0x01' + 'a'.repeat(60) + '00';
const positionIds = [0n, 1n].map((i) => String(BigInt(conditionId) + i));
const market = {
  id: '901',
  slug: 'bitcoin-up-or-down',
  question: 'Bitcoin Up or Down?',
  conditionId,
  positionIds,
  version: 'v2',
  active: true,
  closed: false,
  acceptingOrders: true,
  resolutionStatus: 'active',
  outcomes: '["Up","Down"]',
  outcomePrices: '["0.55","0.45"]',
  liquidity: '200',
  endDate: new Date(Date.now() + 1800000).toISOString(),
};
const order = {
  conditionId,
  marketId: market.id,
  marketSlug: market.slug,
  marketEndAt: market.endDate,
  targetTokenId: positionIds[1],
  targetOutcome: 'Down',
  adminUserId: 'agent',
  clubSlug: 'hft-gods',
  commitAmount: scheduledBudget,
};

test('V2 requires explicit version, supported module, both canonical positions and unambiguous outcomes', () => {
  assert.equal(matchesScheduledOrder(market, 'v2', order, 1), true);
  assert.equal(matchesScheduledOrder(market, 'v1', order, 1), false);
  assert.equal(matchesCtfOrder({ ...market, clobTokenIds: positionIds }, order), false);
  assert.ok(v2MarketAssets({ ...market, clobTokenIds: JSON.stringify(positionIds) }));
  for (const patch of [
    { version: undefined },
    { version: 'v1' },
    { active: false },
    { closed: true },
    { acceptingOrders: false },
    { resolutionStatus: 'resolved' },
    { positionIds: undefined, clobTokenIds: positionIds },
    { clobTokenIds: ['1', '2'] },
    { positionIds: JSON.stringify(positionIds) },
    { positionIds: positionIds.slice().reverse() },
    { positionIds: ['0' + positionIds[0], positionIds[1]] },
    { positionIds: [positionIds[0], '2'] },
    { outcomes: ['Down', 'down'] },
    { outcomes: ['Up', 'Down', 'Other'] },
    { endDate: 'invalid' },
  ])
    assert.equal(v2MarketAssets({ ...market, ...patch }), null);
  for (const module of ['02', '03']) {
    const id = '0x' + module + conditionId.slice(4);
    const positions = [0n, 1n].map((i) => String(BigInt(id) + i));
    assert.equal(
      !!v2MarketAssets({ ...market, conditionId: id, positionIds: positions }),
      module === '02'
    );
  }
  for (const patch of [
    { marketSlug: 'changed' },
    { marketId: '123' },
    { marketEndAt: undefined },
    { marketEndAt: new Date(Date.now() + 1000000).toISOString() },
    { conditionId: '0x' + '0'.repeat(64) },
    { targetOutcome: 'Up' },
    { targetTokenId: positionIds[0] },
  ])
    assert.equal(matchesScheduledOrder(market, 'v2', { ...order, ...patch }, 1), false);
  for (const ms of [1_000, 4_000_000]) {
    const endDate = new Date(Date.now() + ms).toISOString();
    assert.equal(
      matchesScheduledOrder({ ...market, endDate }, 'v2', { ...order, marketEndAt: endDate }, 1),
      false
    );
  }
});

test('scheduled search keeps each original window, filters mixed feeds, and never opts a manual run into V2', async (t) => {
  const requests = [];
  t.mock.method(GammaController, 'listMarkets', async (params) => {
    requests.push(params);
    return [market];
  });
  const params = { slug: 'hft-gods', protocols: ['v1', 'v2'], shortlist: async (rows) => rows };
  const config = agents.find((a) => a.id === params.slug).strategy;
  delete process.env.AGENT_PROTOCOL_V2;
  assert.throws(() => candidateSearch(config, scheduledBudget, params));
  process.env.AGENT_PROTOCOL_V2 = 'true';
  assert.throws(() => candidateSearch(config, scheduledBudget, { ...params, slug: 'team-canada' }));
  assert.throws(() => candidateSearch(config, '1100001', params));
  const manual = await candidateSearch(config, scheduledBudget)(0, 0, new Set());
  assert.equal(manual.candidates.length, 0);
  assert.deepEqual(
    requests.map((p) => p.version),
    ['v1']
  );
  const hours = [];
  for (const { id: slug, strategy } of agents.filter((a) => a.enabled)) {
    requests.length = 0;
    const result = await candidateSearch(strategy, scheduledBudget, { ...params, slug })(
      0,
      0,
      new Set()
    );
    assert.deepEqual(
      requests.map((p) => p.version),
      ['v1', 'v2']
    );
    const duration = requests.map(
      (p) => (Date.parse(p.endDateMax) - Date.parse(p.endDateMin)) / 3_600_000
    );
    assert.equal(duration[0], duration[1]);
    hours.push(duration[1]);
    if (['hft-gods', 'openai-predicts', 'crypto-vol-swing'].includes(slug)) {
      assert.equal(result.candidates.length, 1);
      assert.equal(result.candidates[0].protocol, 'v2');
      assert.deepEqual(result.candidates[0].assetIds, positionIds);
    } else assert.equal(result.candidates.length, 0);
  }
  assert.deepEqual(hours, [24, 1, 72, 48, 24, 72]);
  for (const [slug, query, question] of [
    ['hft-gods', 'bitcoin', 'Other market'],
    ['daily-sports', 'fight', 'Will Congress fight this law?'],
    ['crypto-vol-swing', 'crypto', 'Will the new crypto exchange open?'],
    ['us-politics-daily', 'election', 'German election'],
  ])
    assert.equal(marketMatchesQuery({ question, description: query }, query, slug), false);
});

function mockPublicQuotes(t, rpc) {
  const state = {
    fees: {
      c: conditionId,
      v: 'v2',
      ao: true,
      t: [
        { t: positionIds[0], o: 'Up' },
        { t: positionIds[1], o: 'Down' },
      ],
      fd: { r: 0.05, e: 1, to: true },
    },
    free: {
      condition_id: conditionId,
      version: 'v2',
      accepting_orders: true,
      active: true,
      closed: false,
      taker_base_fee: 0,
    },
    book: { market: conditionId, version: 'v2' },
  };
  t.mock.method(global, 'fetch', async (url, init) => {
    const { pathname, searchParams, origin } = new URL(url);
    if (rpc && origin === 'https://rpc.invalid') return rpc(JSON.parse(init.body));
    assert.equal(origin, 'https://clob.polymarket.com');
    assert.equal(init.method ?? 'GET', 'GET');
    assert.equal(init.headers, undefined);
    if (pathname === '/clob-markets/' + conditionId) return Response.json(state.fees);
    if (pathname === '/markets/' + conditionId) return Response.json(state.free);
    assert.equal(pathname, '/book');
    const id = searchParams.get('token_id');
    const asks =
      id === positionIds[1]
        ? [
            { price: '0.46', size: '2' },
            { price: '0.44', size: '1' },
          ]
        : [];
    return Response.json({ asset_id: id, asks, ...state.book });
  });
  return state;
}

test('only executable sides reach the model, preserving the second position id and execution price', async (t) => {
  mockPublicQuotes(t);
  const candidate = {
    ...order,
    endDateMs: Date.parse(order.marketEndAt),
    protocol: 'v2',
    outcomes: ['Up', 'Down'],
    assetIds: positionIds,
  };
  const { open, unavailable } = await executableCandidates([candidate], scheduledBuyPrices);
  assert.equal(unavailable, 0);
  assert.deepEqual(open[0].outcomes, ['Down']);
  assert.deepEqual(open[0].outcomePrices, ['0.46']);
  const choose = (overrides) =>
    chooseMarketAndOutcomeWithLlm({
      candidates: open,
      clubSlug: order.clubSlug,
      iteration: 0,
      config: { provider: 'openai', model: 'fixture' },
      aiSdk: {
        providerFactories: { openai: () => ({}) },
        generateObject: async () => ({ object: { ...order, reasoning: 'test', ...overrides } }),
      },
    });
  assert.equal((await choose({})).targetTokenId, positionIds[1]);
  await assert.rejects(choose({ targetOutcome: 'Up' }));
  await assert.rejects(choose({ marketId: '000' }));
});

test('final scheduled quote verifies fees, CLOB protocol, position, condition and liquidity, including free markets', async (t) => {
  const state = mockPublicQuotes(t);
  await assertBuyBudget(order, 'v2');
  await assert.rejects(assertBuyBudget(order), { code: 'FEE_QUOTE_UNAVAILABLE' });
  await assert.rejects(assertBuyBudget({ ...order, commitAmount: '1100001' }, 'v2'), {
    code: 'AGENT_SCOPE',
  });
  const fees = state.fees;
  const unavailable = { code: 'FEE_QUOTE_UNAVAILABLE' };
  for (const patch of [
    { ao: false },
    { v: undefined },
    { v: 'v1' },
    { c: 'wrong' },
    { t: fees.t.slice().reverse() },
    { t: [fees.t[0], { ...fees.t[1], o: 'Wrong' }] },
    { fd: { ...fees.fd, r: 0.1 } },
    { fd: { ...fees.fd, e: 2 } },
  ]) {
    state.fees = { ...fees, ...patch };
    await assert.rejects(assertBuyBudget(order, 'v2'), unavailable);
  }
  state.fees = { ...fees, fd: undefined };
  await assertBuyBudget(order, 'v2');
  state.free.taker_base_fee = 1;
  await assert.rejects(assertBuyBudget(order, 'v2'), unavailable);
  state.free.taker_base_fee = 0;
  const book = state.book;
  for (const patch of [
    { version: undefined },
    { version: 'v1' },
    { market: 'wrong' },
    { asset_id: positionIds[0] },
  ]) {
    state.book = { ...book, ...patch };
    await assert.rejects(assertBuyBudget(order, 'v2'), unavailable);
  }
  state.book = { ...book, asks: [] };
  await assert.rejects(assertBuyBudget(order, 'v2'), { code: 'INSUFFICIENT_LIQUIDITY' });
});

test('V2 intake requires internal schedule context, independently rechecks approvals and tags only the agent COMMIT', async (t) => {
  t.mock.method(GammaController, 'getMarket', async () => market);
  t.mock.method(PredictionRoundController, 'getClubIdOrThrow', async () => 'club');
  t.mock.method(PredictionRoundController, 'requireAdminOrThrow', async () => {});
  const safe = toHex(10, { size: 20 });
  t.mock.method(
    ClubWalletController,
    'requireActiveClubWallets',
    async () => new Map([['agent', { id: 'safe', polymarketSafeAddress: safe }]])
  );
  const commits = [];
  globalThis.prisma.$transaction = async (run) =>
    run({
      $queryRaw: async (sql) => (sql[0].includes('clock_timestamp') ? [{ now: new Date() }] : []),
      clubWallet: { findFirst: async () => ({ id: 'safe' }) },
      predictionRound: {
        findFirst: async () => null,
        create: async ({ data }) => ({ id: 'round', ...data }),
      },
      withdrawal: { findMany: async () => [] },
      ledgerEntry: { createMany: async ({ data }) => commits.push(...data) },
    });
  let allowance = 0n;
  mockPublicQuotes(t, ({ id, method, params }) => {
    assert.equal(method, 'eth_call');
    const {
      args: [calls],
    } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data });
    assert.equal(calls.length, 3);
    const values = { '0x70a08231': 1_100_000n, '0xdd62ed3e': allowance, '0xe985e9c5': 1n };
    const result = encodeFunctionResult({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      result: calls.map(({ callData }) => ({
        success: true,
        returnData: toHex(values[callData.slice(0, 10)], { size: 32 }),
      })),
    });
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const create = (...args) =>
    PredictionRoundController.createPredictionRound(
      { ...order, scheduledSafe: safe, scheduledProtocol: 'v2' },
      ...args
    );
  delete process.env.AGENT_PROTOCOL_V2;
  await assert.rejects(create(safe, 'v2'), { code: 'AGENT_SCOPE' });
  process.env.AGENT_PROTOCOL_V2 = 'true';
  await assert.rejects(create(), { code: 'UNSUPPORTED_MARKET' });
  await assert.rejects(create(safe, 'v1'), { code: 'UNSUPPORTED_MARKET' });
  await assert.rejects(create(undefined, 'v2'), { code: 'AGENT_SCOPE' });
  await assert.rejects(create(safe, 'v2'), { code: 'APPROVALS_REQUIRED' });
  assert.equal(commits.length, 0);
  allowance = 1_100_000n;
  await create(safe, 'v2');
  assert.equal(commits.length, 1);
  assert.deepEqual(commits[0].metadata, { protocol: 'v2', source: 'scheduled-agent' });
  assert.equal(commits[0].amount, '-1100000');
  assert.equal(commits[0].userId, 'agent');
});

test('scheduler only filters a fully validated inventory by one exact slug in check or commit mode', () => {
  const { scheduledRun } = require('@/scripts/agents/scheduled-agents');
  const { scheduledWallets } = require('@/scripts/agents/agent-schedule');
  const map = Object.fromEntries(
    agents.filter((a) => a.enabled).map((a, i) => [a.id, toHex(i + 1, { size: 20 })])
  );
  const inventory = () => scheduledWallets(JSON.stringify(map));
  assert.deepEqual(scheduledRun([], inventory), { mode: '--check', wallets: inventory() });
  for (const mode of ['--check', '--commit']) {
    const run = scheduledRun([mode, '--club=hft-gods'], inventory);
    assert.equal(run.mode, mode);
    assert.deepEqual(
      run.wallets.map((w) => w.slug),
      ['hft-gods']
    );
  }
  for (const args of [
    ['--status', '--club=hft-gods'],
    ['--check', '--club=hft-gods', '--club=daily-sports'],
    ['--check', '--club=team-canada'],
    ['--commit', '--club='],
    ['--commit', '--club=HFT-Gods'],
  ])
    assert.throws(() => scheduledRun(args, inventory));
  delete map['daily-sports'];
  assert.throws(() => scheduledRun(['--commit', '--club=hft-gods'], inventory));
});
