import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFunctionData, erc20Abi, erc1155Abi, maxUint256 } from 'viem';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import { matchesCtfOrder } from '../controllers/GammaController';
import { buildApprovalTransactions, tradingStatus } from './polymarket-collateral';
import { getPusdTokenAddress } from './polymarket';
import { fetchPriceHistory } from './polymarket-history';
import { readPrice } from './polymarket-prices';
import { adapterForWinner, redemptionApprovalTransaction } from './club-redemption';

test('redemption selects the adapter only for an exact closed, undisputed CTF winner', () => {
  const conditionId = '0x' + 'ac'.repeat(32);
  const round = { conditionId, targetTokenId: '2', targetOutcome: 'No', outcome: 'No' };
  const market = {
    condition_id: conditionId,
    version: 'v1',
    closed: true,
    accepting_orders: false,
    neg_risk: true,
    tokens: [
      { token_id: '1', outcome: 'Yes', winner: false },
      { token_id: '2', outcome: 'No', winner: true },
    ],
  };
  assert.equal(adapterForWinner(round, market), 'negative-risk');
  assert.equal(adapterForWinner(round, { ...market, neg_risk: false }), 'standard');
  for (const patch of [
    { version: 'v2' },
    { version: undefined },
    { closed: false },
    { accepting_orders: true },
    { neg_risk: undefined },
    { neg_risk: 'false' },
    { neg_risk: null },
    { condition_id: '0x' + 'bc'.repeat(32) },
    { tokens: market.tokens.map((t) => ({ ...t, winner: true })) },
    { tokens: [market.tokens[1], market.tokens[1]] },
    { is_50_50_outcome: true },
    { uma_resolution_status: 'disputed' },
  ])
    assert.equal(adapterForWinner(round, { ...market, ...patch }), null);
  for (const patch of [{ targetTokenId: '1' }, { outcome: 'Yes' }, { targetOutcome: 'Yes' }]) {
    assert.equal(adapterForWinner({ ...round, ...patch }, market), null);
  }
});

test('split approvals require the exact CTF position and a final 50/50 result on both sides', () => {
  const conditionId = '0x' + 'ac'.repeat(32);
  const round = { conditionId, targetTokenId: '2', targetOutcome: 'Blitzkrieg', outcome: '50/50' };
  const market = {
    condition_id: conditionId,
    version: 'v1',
    closed: true,
    accepting_orders: false,
    neg_risk: false,
    is_50_50_outcome: true,
    tokens: [
      { token_id: '1', outcome: 'SportsBetExpert', winner: false },
      { token_id: '2', outcome: 'Blitzkrieg', winner: false },
    ],
  };
  assert.equal(adapterForWinner(round, market), 'standard');
  assert.equal(adapterForWinner(round, { ...market, neg_risk: true }), 'negative-risk');
  assert.equal(
    adapterForWinner({ ...round, targetTokenId: '1', targetOutcome: 'SportsBetExpert' }, market),
    'standard'
  );
  for (const patch of [
    { version: 'v2' },
    { version: undefined },
    { closed: false },
    { accepting_orders: true },
    { neg_risk: undefined },
    { condition_id: '0x' + 'bc'.repeat(32) },
    { tokens: [{ ...market.tokens[0], winner: true }, market.tokens[1]] },
    { tokens: [market.tokens[0], { ...market.tokens[1], winner: true }] },
    { tokens: [market.tokens[1], market.tokens[1]] },
    { tokens: [{ ...market.tokens[0], outcome: '50/50' }, market.tokens[1]] },
    { is_50_50_outcome: false },
    { is_50_50_outcome: undefined },
    { is_50_50_outcome: 'true' },
    { resolution_status: 'disputed' },
    { resolutionStatus: 'proposed' },
    { uma_resolution_status: 'disputed' },
    { umaResolutionStatus: 'proposed' },
    { status: 'proposed' },
  ]) {
    assert.equal(adapterForWinner(round, { ...market, ...patch }), null);
  }
  for (const patch of [
    { targetTokenId: '1' },
    { targetOutcome: 'SportsBetExpert' },
    { outcome: 'Blitzkrieg' },
    { outcome: ' 50/50 ' },
    { outcome: null },
  ]) {
    assert.equal(adapterForWinner({ ...round, ...patch }, market), null);
  }
});

test('redemption grants CTF access to only the selected collateral adapter', () => {
  for (const [adapter, operator] of [
    ['standard', contracts.collateralAdapter],
    ['negative-risk', contracts.negRiskCollateralAdapter],
  ] as const) {
    const tx = redemptionApprovalTransaction(adapter);
    assert.equal(tx.to, contracts.ctf);
    assert.equal(tx.value, '0');
    const decoded = decodeFunctionData({ abi: erc1155Abi, data: tx.data });
    assert.equal(decoded.functionName, 'setApprovalForAll');
    assert.deepEqual(decoded.args, [operator, true]);
  }
});

test('new collateral is Polygon pUSD and never the old USDC.e override', () => {
  const old = process.env.NEXT_PUBLIC_USDC_TOKEN_ADDRESS;
  try {
    process.env.NEXT_PUBLIC_USDC_TOKEN_ADDRESS = contracts.usdcE;
    assert.equal(getPusdTokenAddress(137), contracts.pUsd);
    assert.equal(getPusdTokenAddress(80002), null);
  } finally {
    if (old === undefined) delete process.env.NEXT_PUBLIC_USDC_TOKEN_ADDRESS;
    else process.env.NEXT_PUBLIC_USDC_TOKEN_ADDRESS = old;
  }
});

test('an existing Safe grants only missing pUSD and CTF permissions', () => {
  const status = tradingStatus(0n, [0n, 0n, 0n], [false, false, true, false, false]);
  assert.equal(status.ready, false);
  const txs = buildApprovalTransactions(status);
  const spenders = [contracts.exchange, contracts.negRiskExchange, contracts.negRiskAdapter];
  const operators = [
    contracts.exchange,
    contracts.negRiskExchange,
    contracts.collateralAdapter,
    contracts.negRiskCollateralAdapter,
  ];
  assert.equal(txs.length, spenders.length + operators.length);
  for (const [i, spender] of spenders.entries()) {
    assert.equal(txs[i].to, contracts.pUsd);
    const decoded = decodeFunctionData({ abi: erc20Abi, data: txs[i].data });
    assert.equal(decoded.functionName, 'approve');
    assert.deepEqual(decoded.args, [spender, maxUint256]);
  }
  for (const [i, operator] of operators.entries()) {
    const tx = txs[i + spenders.length];
    assert.equal(tx.to, contracts.ctf);
    const decoded = decodeFunctionData({ abi: erc1155Abi, data: tx.data });
    assert.equal(decoded.functionName, 'setApprovalForAll');
    assert.deepEqual(decoded.args, [operator, true]);
  }

  const ready = tradingStatus(
    1_000_000n,
    [maxUint256, maxUint256, maxUint256],
    [true, true, true, true, true]
  );
  assert.equal(ready.ready, true);
  assert.equal(
    tradingStatus(1_000_000n, [1n, maxUint256, maxUint256], [true, true, true, true, true]).ready,
    false
  );
  assert.deepEqual(buildApprovalTransactions(ready), []);
  assert.throws(() => tradingStatus(0n, [], []), /Incomplete/);
});

test('only verified CTF markets and the exact selected outcome can be committed', () => {
  const conditionId = '0x' + 'ab'.repeat(32);
  const input = { conditionId, targetOutcome: 'No', targetTokenId: '123' };
  const market = {
    version: 'v1',
    conditionId,
    closed: false,
    acceptingOrders: true,
    outcomes: '["Yes","No"]',
    clobTokenIds: '["456","123"]',
    positionIds: ['12', '13'],
  };
  assert.equal(matchesCtfOrder(market, input), true);
  for (const patch of [
    { version: 'v2' },
    { version: undefined },
    { closed: true },
    { acceptingOrders: false },
    { conditionId: '0x123' },
    { clobTokenIds: 'invalid' },
  ])
    assert.equal(matchesCtfOrder({ ...market, ...patch }, input), false);
  assert.equal(matchesCtfOrder(market, { ...input, targetTokenId: '456' }), false);
  assert.equal(matchesCtfOrder(market, { ...input, targetTokenId: '13' }), false);
});

test('CLOB price responses normalize to strings and preserve zero', () => {
  assert.equal(readPrice({ mid: '0.42' }, 'mid'), '0.42');
  assert.equal(readPrice({ price: 0 }, 'price'), '0');
  assert.equal(readPrice('0.81', 'mid'), '0.81');
  assert.equal(readPrice({ error: 'missing book' }, 'mid'), null);
  assert.equal(readPrice({ mid: '-1' }, 'mid'), null);
});

test('Data API v2 price history follows cursors and includes the terminal price', async (t) => {
  const urls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    urls.push(url);
    return Response.json(
      url.searchParams.has('cursor')
        ? { data: [{ timestamp: 20, price: 0 }], pagination: { next_cursor: null } }
        : { data: [{ timestamp: 10, price: 0.6 }], pagination: { next_cursor: 'opaque' } }
    );
  });
  const points = await fetchPriceHistory('123');
  assert.deepEqual(points, [
    { t: 10, p: 0.6 },
    { t: 20, p: 0 },
  ]);
  assert.equal(
    urls[0].href,
    'https://data-api.polymarket.com/v2/prices-history?token_id=123&interval=max'
  );
  assert.equal(urls[1].searchParams.get('cursor'), 'opaque');
});
