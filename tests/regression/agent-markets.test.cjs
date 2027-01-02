'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createAgentMarketWindow,
  marketMatchesQuery,
} = require('../../apps/web/src/scripts/agents/agent-market-window.ts');

const open = {
  version: 'v1',
  closed: false,
  acceptingOrders: true,
  feesEnabled: false,
  endDateMs: Date.now() + 60_000,
};

test('a page of unusable markets cannot exhaust the candidate budget', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const params = new URL(url).searchParams;
    assert.equal(params.get('version'), 'v1');
    assert.equal(params.get('limit'), '100');
    const offset = Number(params.get('offset'));
    requests.push(offset);
    if (!offset)
      return Response.json(
        Array.from({ length: 100 }, (_, i) => ({
          ...open,
          conditionId: String(i),
          feesEnabled: true,
        }))
      );
    return Response.json([
      { ...open, conditionId: 'v2', version: 'v2' },
      { ...open, conditionId: 'off', acceptingOrders: false },
      { ...open, conditionId: 'closed', closed: true },
      { ...open, conditionId: 'expired', endDateMs: Date.now() - 1000 },
      { ...open, conditionId: 'late', endDateMs: Date.now() + 7200000 },
      { ...open, conditionId: 'recent' },
      { ...open, conditionId: 'one' },
      { ...open, conditionId: 'one' },
      { ...open, conditionId: 'two' },
    ]);
  });
  const search = createAgentMarketWindow(1, '1000000');
  const used = new Set(['recent']);
  const find = async (n) => (await search((rows) => rows, used, n)).map((m) => m.conditionId);
  assert.deepEqual(await find(1), ['one']);
  assert.deepEqual(await find(200), ['one', 'two']);
  used.add('one');
  assert.deepEqual(await find(1), ['two']);
  assert.deepEqual(requests, [0, 100]);
  const larger = createAgentMarketWindow(1, '1100000');
  assert.equal((await larger((rows) => rows, used, 1))[0].conditionId, '0');
});

test('scans are bounded and do not retry the feed for every topic', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      Array.from({ length: 100 }, (_, i) => ({ ...open, conditionId: String(i), version: 'v2' }))
    )
  );
  const search = createAgentMarketWindow(1, '1000000');
  for (let i = 0; i < 3; i++) assert.deepEqual(await search((rows) => rows, new Set(), 1), []);
  assert.equal(fetch.mock.callCount(), 12);
});

test('agent topics match whole words, phrases and sporting events', () => {
  for (const [query, question] of [
    ['rates', 'United Arab Emirates'],
    ['sports', 'Deconfliction protocols'],
    ['nba', 'Donbas'],
    ['nfl', 'Inflation'],
    ['sports', 'Sudan fighting'],
    ['sports', 'SCOTUS accepts sports event contract case'],
    ['ai', 'Ukraine'],
    ['jobs report', 'A report on the election'],
  ])
    assert.equal(marketMatchesQuery({ question }, query), false, question);
  assert.equal(marketMatchesQuery({ slug: 'fed-interest-rates' }, 'rates'), true);
  assert.equal(marketMatchesQuery({ question: 'AI: new models?' }, 'ai'), true);
  assert.equal(
    marketMatchesQuery({ question: 'Will the next Gemini Carbon model (4.1+) be released?' }, 'ai'),
    true
  );
  assert.equal(marketMatchesQuery({ question: 'Gemini exchange transaction volume' }, 'ai'), false);
  assert.equal(
    marketMatchesQuery({ question: 'Champions League final?' }, 'champions league'),
    true
  );
  assert.equal(marketMatchesQuery({ tags: [{ label: 'Sports' }] }, 'sports'), true);
  assert.equal(marketMatchesQuery({ sportsMarketType: 'spreads' }, 'sports'), true);
  assert.equal(marketMatchesQuery({ question: 'NBA: points' }, 'sports'), true);
});

test('scan only uses public markets, even with order execution enabled', () => {
  const { spawnSync } = require('node:child_process');
  const run = (flags) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `
      process.argv = ['node', 'run-agent.ts', ...${JSON.stringify(flags)}];
      const { GammaController } = require('./apps/web/src/controllers/GammaController.ts');
      GammaController.listMarkets = async () => [{
        ...${JSON.stringify(open)}, id: '9', active: true,
        question: 'Will Bitcoin rise?', slug: 'bitcoin-up', conditionId: '0x' + 'f'.repeat(64),
        endDate: new Date(Date.now() + 60000).toISOString(), outcomes: ['Yes','No'],
        clobTokenIds: ['1','2']
      }];
      const shared = require('./apps/web/src/scripts/agents/shared.ts');
      shared.loadEnvForScripts = () => { throw new Error('must not load credentials'); };
      globalThis.fetch = () => { throw new Error('unexpected network call'); };
      require('./apps/web/src/scripts/agents/run-agent.ts').main().catch(() => {process.exitCode=1;});
    `,
      ],
      {
        env: { PATH: process.env.PATH, NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED: 'true' },
        encoding: 'utf8',
        timeout: 5000,
      }
    );
  const flags = ['--agent=openai-predicts', '--mode=scan'];
  const scan = run(flags);
  assert.equal(scan.status, 0, scan.stderr);
  assert.match(scan.stdout, /Scan agent=openai-predicts budget=1.00 query=bitcoin candidates=1/);
  assert.equal(run(['--agent=team-canada', '--mode=scan']).status, 1);
  for (const conflict of [
    ['--mode=commit', ...flags],
    ['--agent=openai-predicts', '--mode', 'scan', '--mode=commit'],
  ]) {
    const rejected = run(conflict);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /Specify exactly one mode/);
  }
});
