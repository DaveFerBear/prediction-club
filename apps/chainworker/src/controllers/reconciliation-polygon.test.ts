import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import { maxUint256, padHex, toFunctionSelector, toHex, zeroHash, type Hex } from 'viem';
import { buyExchanges, buyTopics } from '../reconciliation/evidence';
import { createPolygonAudit } from '../reconciliation/polygon';

const endpoint = 'https://rpc.invalid/private-key';
const word = (n: number | bigint) => toHex(n, { size: 32 });
const hash = word(0xabcd);
const upper = word(0xabcd).replace('abcd', 'ABCD') as Hex;
const order = word(0xff);
const origin = 1700000000n;
const block = (n: bigint, seconds = 2n) => ({
  hash: word(n + 50000n),
  number: toHex(n),
  timestamp: toHex(origin + seconds * n),
  transactions: [],
});
const orderTime = Number(origin + 19800n) * 1000;
const log = {
  transactionHash: hash,
  blockNumber: toHex(9900),
  blockHash: block(9900n).hash,
  logIndex: '0x0',
  address: buyExchanges[0],
  topics: [buyTopics[0], order, word(1), word(2)],
  removed: false,
};

function mockRpc(t: TestContext, seconds = 2n, height = 10000n) {
  const state = {
    calls: [] as string[],
    chain: '0x89',
    tip: block(height, seconds),
    receipt: {
      transactionHash: hash,
      status: '0x1',
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      logs: [log],
    },
    logs: [log],
    payouts: [1, 0],
  };
  function readCtf(to: string, data: string) {
    const selector = data.slice(0, 10);
    const wrapped = padHex('0xab', { size: 20 });
    if (selector === toFunctionSelector('wcol()')) {
      assert.equal(to.toLowerCase(), contracts.negRiskAdapter.toLowerCase());
      return padHex(wrapped, { size: 32 });
    }
    assert.equal(to.toLowerCase(), contracts.ctf.toLowerCase());
    const arg = Number(BigInt('0x' + data.slice(-64)));
    switch (selector) {
      case toFunctionSelector('getOutcomeSlotCount(bytes32)'):
        return word(2);
      case toFunctionSelector('payoutDenominator(bytes32)'):
        return word(state.payouts[0] + state.payouts[1]);
      case toFunctionSelector('payoutNumerators(bytes32,uint256)'):
        return word(state.payouts[arg]);
      case toFunctionSelector('getCollectionId(bytes32,bytes32,uint256)'):
        return word(arg);
      case toFunctionSelector('getPositionId(address,bytes32)'): {
        const collateral = '0x' + data.slice(34, 74);
        assert.ok([contracts.usdcE.toLowerCase(), wrapped].includes(collateral));
        return word((collateral === wrapped ? 200 : 100) + arg);
      }
      default:
        assert.fail('Unexpected contract read');
    }
  }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, endpoint);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    const { method, params, id } = JSON.parse(String(init.body));
    state.calls.push(method);
    let result;
    switch (method) {
      case 'eth_chainId':
        result = state.chain;
        break;
      case 'eth_getBlockByNumber':
        result = params[0] === 'finalized' ? state.tip : block(BigInt(params[0]), seconds);
        break;
      case 'eth_getTransactionReceipt':
        assert.deepEqual(params, [hash]);
        result = state.receipt;
        break;
      case 'eth_call':
        assert.equal(params[1], toHex(10000));
        assert.equal(params[0].from, undefined);
        result = readCtf(params[0].to, params[0].data);
        break;
      case 'eth_getLogs': {
        const { address, topics, fromBlock, toBlock } = params[0];
        assert.deepEqual(address, buyExchanges);
        assert.deepEqual(topics, [buyTopics, order]);
        assert.ok(BigInt(fromBlock) <= 9900n && BigInt(toBlock) >= 9900n);
        assert.ok(BigInt(toBlock) - BigInt(fromBlock) < 512n && BigInt(toBlock) <= height);
        result = state.logs;
        break;
      }
      default:
        assert.fail('Unexpected RPC method');
    }
    return Response.json({ id, jsonrpc: '2.0', result });
  });
  return state;
}

test('audit requires HTTPS and a finalized Polygon block before any other reads', async (t) => {
  const state = mockRpc(t);
  for (const url of ['http://rpc.invalid', 'https://user:password@rpc.invalid', 'bad url'])
    await assert.rejects(createPolygonAudit(url), /Invalid Polygon audit endpoint/);
  assert.deepEqual(state.calls, []);
  state.chain = '0x1';
  await assert.rejects(createPolygonAudit(endpoint), /Unexpected audit chain/);
  assert.deepEqual(state.calls, ['eth_chainId']);
  state.chain = '0x89';
  state.tip.hash = zeroHash;
  await assert.rejects(createPolygonAudit(endpoint), /Invalid finalized Polygon block/);
});

test('provider errors cannot expose the RPC URL', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error(endpoint);
  });
  await assert.rejects(createPolygonAudit(endpoint), {
    message: 'Unable to identify Polygon chain',
  });
});

test('receipt cache uses one normalized transaction and a frozen finalized height', async (t) => {
  const state = mockRpc(t);
  const audit = await createPolygonAudit(endpoint);
  assert.equal(audit.block, 10000n);
  state.tip = block(20000n);
  const [a, b] = await Promise.all([audit.receipt(upper), audit.receipt(hash)]);
  assert.equal(a.transactionHash, hash);
  assert.strictEqual(a, b);
  await assert.rejects(audit.receipt(zeroHash));
  assert.deepEqual(state.calls, [
    'eth_chainId',
    'eth_getBlockByNumber',
    'eth_getTransactionReceipt',
    'eth_getBlockByNumber',
  ]);
});

test('reverted, mismatched, orphaned or newer receipts never count as finalized', async (t) => {
  const state = mockRpc(t);
  const original = state.receipt;
  for (const change of [
    { status: '0x0' },
    { transactionHash: word(1) },
    { blockHash: word(2), logs: [] },
    { logs: [{ ...log, removed: true }] },
    { logs: [log, log] },
    { blockNumber: toHex(10001), blockHash: block(10001n).hash, logs: [] },
  ]) {
    state.tip = block(10000n);
    const audit = await createPolygonAudit(endpoint);
    state.tip = block(20000n);
    state.receipt = { ...original, ...change };
    await assert.rejects(audit.receipt(hash), /Missing or inconsistent/);
  }
});

test('win and loss require exact CTF IDs for standard and wrapped collateral at the pinned block', async (t) => {
  const state = mockRpc(t);
  const audit = await createPolygonAudit(endpoint);
  state.tip = block(20000n);
  assert.equal(await audit.outcome(hash, '101'), 'win');
  const count = state.calls.length;
  assert.equal(await audit.outcome(upper, '102'), 'loss');
  assert.equal(state.calls.length, count);
  state.payouts = [0, 1];
  assert.equal(await audit.outcome(order, '201'), 'loss');
  assert.equal(await audit.outcome(order, '202'), 'win');
  await assert.rejects(audit.outcome(order, '999'));
  for (const token of ['01', '0', '-1', '1.1', String(maxUint256 + 1n)])
    await assert.rejects(audit.outcome(order, token), /Invalid CTF token/);
  await assert.rejects(audit.outcome(zeroHash, '101'));
  state.payouts = [0, 0];
  await assert.rejects(audit.outcome(word(5), '101'));
  state.payouts = [1, 2];
  await assert.rejects(audit.outcome(word(6), '102'));
});

test('only equal positive payouts verify as splits for either side of the exact condition', async (t) => {
  const state = mockRpc(t);
  const audit = await createPolygonAudit(endpoint);
  state.payouts = [1, 1];
  for (const token of ['101', '102', '201', '202'])
    assert.equal(await audit.outcome(hash, token), 'split');
  await assert.rejects(audit.outcome(hash, '999'));
  state.payouts = [3, 3];
  assert.equal(await audit.outcome(order, '101'), 'split');
});

test('fill recovery scans only the exact order on pinned exchanges in a bounded finalized range', async (t) => {
  const state = mockRpc(t);
  const audit = await createPolygonAudit(endpoint);
  state.logs = [log, { ...log, transactionHash: upper }];
  assert.deepEqual(await audit.findFills(order, orderTime), [hash]);
  state.logs = [];
  assert.deepEqual(await audit.findFills(order, orderTime), []);
  for (const change of [
    { removed: true },
    { topics: [buyTopics[0], word(3)] },
    { address: padHex('0xab', { size: 20 }) },
    { blockNumber: toHex(10001) },
  ]) {
    state.logs = [{ ...log, ...change }];
    await assert.rejects(audit.findFills(order, orderTime));
  }
  const count = state.calls.length;
  await assert.rejects(audit.findFills(zeroHash, orderTime));
  await assert.rejects(audit.findFills(order, NaN));
  await assert.rejects(audit.findFills(order, orderTime + 3600000));
  assert.equal(state.calls.length, count);
});

test('historical fill search adapts to observed block times far below the nominal interval', async (t) => {
  const state = mockRpc(t, 1n, 1_000_000n);
  const audit = await createPolygonAudit(endpoint);
  assert.deepEqual(await audit.findFills(order, Number(origin + 9900n) * 1000), [hash]);
  assert.equal(state.calls.filter((m) => m === 'eth_getBlockByNumber').length, 3);
});
