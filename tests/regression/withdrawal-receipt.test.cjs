'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, addr, hash, ctx } = require('./fixtures.cjs');
const { POLYMARKET_CONTRACTS: contracts } = require('@prediction-club/shared/polymarket-contracts');
const { encodeEventTopics, erc20Abi, toEventSelector, toHex, getAddress } = require('viem');
const { reconcileWithdrawals } = require('../../apps/chainworker/src/withdrawals');
const storedAddress = addr(0xabcdef12);
const safe = getAddress(storedAddress);
const destination = addr(71);
const read = (id) => db.withdrawal.findUniqueOrThrow({ where: { id } });
const debits = (id) => db.ledgerEntry.findMany({ where: { id: 'withdrawal:' + id } });
const poll = () => reconcileWithdrawals(10);
let number = 0;

async function intent(t, asset = 'pUSD') {
  const wallet = await db.clubWallet.update({
    where: { userId_clubId: { userId: 'admin', clubId: ctx.params.slug } },
    data: { polymarketSafeAddress: storedAddress },
  });
  const id = hash(++number);
  const row = await db.withdrawal.create({
    data: {
      id,
      asset,
      clubWalletId: wallet.id,
      safeAddress: safe,
      amount: '250001',
      nonce: String(number),
      destination,
      fromBlock: 50n,
    },
  });
  t.after(async () => {
    await db.withdrawal.deleteMany({ where: { id, status: 'PENDING' } });
  });
  return row;
}

function chain(
  t,
  row,
  { indexed = false, success = true, executionId = row.id, outer = hash(number + 100) } = {}
) {
  const block = { number: '0x34', hash: hash(60), transactions: [] };
  const base = {
    transactionHash: outer,
    transactionIndex: '0x0',
    blockHash: block.hash,
    blockNumber: block.number,
    removed: false,
  };
  const event = toEventSelector(
    'Execution' + (success ? 'Success' : 'Failure') + '(bytes32,uint256)'
  );
  const execution = {
    ...base,
    address: safe,
    logIndex: '0x1',
    topics: indexed ? [event, executionId] : [event],
    data: indexed ? hash(0) : executionId + hash(0).slice(2),
  };
  const transfer = {
    ...base,
    address: row.asset === 'pUSD' ? contracts.pUsd : contracts.usdcE,
    logIndex: '0x0',
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: safe, to: destination },
    }),
    data: toHex(BigInt(row.amount), { size: 32 }),
  };
  const receipt = {
    ...base,
    status: '0x1',
    type: '0x2',
    logs: success ? [transfer, execution] : [execution],
  };
  const state = {
    block,
    receipt,
    execution,
    transfer,
    logs: [execution],
    finalized: 52n,
    start: BigInt(row.nonce),
    end: BigInt(row.nonce) + 1n,
    windows: [],
    chainId: '0x89',
  };
  // Simulate JSON-RPC, including pinned nonce reads and raw logs. No relayer
  // response is supplied to the worker in any of these tests.
  t.mock.method(global, 'fetch', async (_url, { body }) => {
    const { id, method, params } = JSON.parse(body);
    let result;
    switch (method) {
      case 'eth_chainId':
        result = state.chainId;
        break;
      case 'eth_getBlockByNumber':
        result = params[0] === 'finalized' ? { ...block, number: toHex(state.finalized) } : block;
        break;
      case 'eth_getLogs': {
        const { address, fromBlock, toBlock } = params[0];
        assert.equal(address.toLowerCase(), storedAddress);
        state.windows.push([BigInt(fromBlock), BigInt(toBlock)]);
        result = state.logs;
        break;
      }
      case 'eth_getTransactionReceipt':
        assert.equal(params[0], outer);
        result = state.receipt;
        break;
      case 'eth_call':
        assert.equal(params[0].to.toLowerCase(), storedAddress);
        assert.equal(params[0].data, '0xaffed0e0');
        result = toHex(BigInt(params[1]) === state.finalized ? state.end : state.start, {
          size: 32,
        });
        break;
      default:
        assert.fail('Unexpected RPC method ' + method);
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  return state;
}

for (const asset of ['pUSD', 'USDC.e']) {
  test(
    'withdrawal observer recovers ' + asset + ' from a finalized Safe execution exactly once',
    async (t) => {
      const row = await intent(t, asset);
      const rpc = chain(t, row, { indexed: asset === 'USDC.e' });
      rpc.finalized = 49n;
      assert.equal(await poll(), 0);
      assert.equal((await read(row.id)).status, 'PENDING');
      assert.deepEqual(rpc.windows, []);
      rpc.finalized = 52n;
      assert.deepEqual(await Promise.all([poll(), poll()]), [0, 0]);
      assert.equal(await poll(), 0);
      const paid = await read(row.id);
      assert.equal(paid.status, 'CONFIRMED');
      assert.equal(paid.txHash, rpc.receipt.transactionHash);
      assert.equal(paid.relayId, null);
      const entries = await debits(row.id);
      assert.equal(entries.length, 1);
      assert.notEqual(safe, storedAddress);
      assert.equal(entries[0].safeAddress, storedAddress);
      const { type, amount, txHash, clubWalletId, userId } = entries[0];
      assert.deepEqual(
        [type, amount, txHash, clubWalletId, userId, entries[0].asset],
        ['WITHDRAW', '-250001', paid.txHash, row.clubWalletId, 'admin', asset]
      );
    }
  );
}

test('withdrawal observer rejects the wrong chain, missing finality and logs past the finalized tip', async (t) => {
  const row = await intent(t);
  const rpc = chain(t, row);
  rpc.chainId = '0x1';
  await assert.rejects(poll(), /finality/);
  rpc.chainId = '0x89';
  rpc.block.hash = hash(0);
  await assert.rejects(poll(), /finality/);
  rpc.block.hash = rpc.receipt.blockHash;
  rpc.finalized = 51n;
  assert.equal(await poll(), 1);
  assert.equal((await read(row.id)).status, 'PENDING');
  assert.equal((await debits(row.id)).length, 0);
});

test('withdrawal observer skips no history and leaves an unspent nonce pending after a timeout', async (t) => {
  const row = await intent(t);
  const rpc = chain(t, row);
  rpc.finalized = 2600n;
  rpc.logs = [];
  assert.equal(await poll(), 0);
  assert.equal((await read(row.id)).fromBlock, 1050n);
  assert.equal(await poll(), 0);
  assert.deepEqual(rpc.windows, [
    [50n, 1049n],
    [1050n, 2049n],
  ]);
  const blockNumber = toHex(2200);
  rpc.execution.blockNumber =
    rpc.transfer.blockNumber =
    rpc.receipt.blockNumber =
    rpc.block.number =
      blockNumber;
  rpc.logs = [rpc.execution];
  const receipt = rpc.receipt;
  rpc.receipt = null;
  assert.equal(await poll(), 1);
  assert.equal((await read(row.id)).fromBlock, 2050n);
  rpc.receipt = receipt;
  assert.equal(await poll(), 0);
  assert.equal((await read(row.id)).status, 'CONFIRMED');
});

test('withdrawal observer confirms failure only on Safe ExecutionFailure or a proven replacement nonce', async (t) => {
  const row = await intent(t);
  chain(t, row, { success: false });
  assert.equal(await poll(), 0);
  assert.equal((await read(row.id)).status, 'FAILED');
  assert.equal((await debits(row.id)).length, 0);
  t.mock.restoreAll();
  const second = await intent(t);
  const rpc = chain(t, second, { executionId: hash(555) });
  rpc.logs = [];
  assert.equal(await poll(), 1);
  assert.equal((await read(second.id)).status, 'PENDING');
  rpc.logs = [rpc.execution];
  rpc.receipt.logs = [rpc.execution];
  assert.equal(await poll(), 0);
  assert.equal((await read(second.id)).status, 'FAILED');
  assert.equal((await debits(second.id)).length, 0);
});

test('withdrawal observer retains funding on mismatched or ambiguous evidence', async (t) => {
  const row = await intent(t);
  const rpc = chain(t, row);
  const { receipt, execution: e, transfer: x } = rpc;
  for (const logs of [
    [e],
    [x],
    [e, x, x],
    [x, { ...e, address: addr(44) }],
    [x, { ...e, data: hash(444) + hash(0).slice(2) }],
    [e, { ...x, address: contracts.usdcE }],
    [e, { ...x, data: hash(1) }],
    [e, { ...x, topics: [x.topics[0], x.topics[1], hash(31)] }],
    [e, { ...x, topics: [x.topics[0], hash(32), x.topics[2]] }],
    [e, { ...x, removed: true }],
    [e, { ...x, transactionHash: hash(333) }],
  ]) {
    rpc.receipt = { ...receipt, logs };
    assert.equal(await poll(), 1);
    assert.equal((await read(row.id)).status, 'PENDING');
  }
  rpc.receipt = { ...receipt, status: '0x0' };
  assert.equal(await poll(), 1);
  rpc.receipt = { ...receipt, blockHash: hash(57) };
  assert.equal(await poll(), 1);
  rpc.receipt = receipt;
  rpc.block.hash = hash(58);
  assert.equal(await poll(), 1);
  assert.equal((await debits(row.id)).length, 0);
  assert.equal((await read(row.id)).status, 'PENDING');
});

test('withdrawal observer rejects reuse of an already booked receipt and rolls back confirmation', async (t) => {
  const row = await intent(t);
  const rpc = chain(t, row);
  await db.ledgerEntry.create({
    data: {
      safeAddress: safe,
      clubId: ctx.params.slug,
      userId: 'admin',
      type: 'WITHDRAW',
      asset: row.asset,
      amount: '-250001',
      txHash: rpc.receipt.transactionHash,
    },
  });
  assert.equal(await poll(), 1);
  assert.equal((await read(row.id)).status, 'PENDING');
  assert.equal((await debits(row.id)).length, 0);
});

test('withdrawal observer rotates beyond a failing request in a one-item batch', async (t) => {
  const first = await intent(t);
  const next = await intent(t);
  await db.withdrawal.update({ where: { id: first.id }, data: { updatedAt: new Date(0) } });
  const rpc = chain(t, next);
  rpc.logs = [];
  assert.equal(await reconcileWithdrawals(1), 1);
  rpc.logs = [rpc.execution];
  assert.equal(await reconcileWithdrawals(1), 0);
  assert.equal((await read(first.id)).status, 'PENDING');
  assert.equal((await read(next.id)).status, 'CONFIRMED');
});
