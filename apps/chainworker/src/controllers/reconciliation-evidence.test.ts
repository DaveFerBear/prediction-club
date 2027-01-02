import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  encodeAbiParameters,
  padHex,
  parseAbiParameters,
  toEventSelector,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type Log,
  type TransactionReceipt,
} from 'viem';
import { buyExchanges, verifyBuy, verifyPayout } from '../reconciliation/evidence';

const safe = padHex('0x12', { size: 20 });
const other = padHex('0x34', { size: 20 });
const orderId = padHex('0xab');
const tokenId = '456';
const position = { safe, tokenId, asset: 'pUSD' };
const order = { ...position, orderId };
const principal = 9750000n;
const quantity = 19500000n;
const fee = 243750n;
type Event = Pick<Log, 'address' | 'topics' | 'data'>;

function receipt(logs: Event[], n = 1) {
  const transactionHash = toHex(n, { size: 32 });
  return {
    status: 'success',
    transactionHash,
    logs: logs.map((log, logIndex) => ({ ...log, logIndex, transactionHash, removed: false })),
  } as TransactionReceipt;
}

function transfer(address: Address, from: Address, to: Address, value: bigint): Event {
  return {
    address,
    topics: [toEventSelector('Transfer(address,address,uint256)'), padHex(from), padHex(to)],
    data: toHex(value, { size: 32 }),
  };
}

function shares(operator: Address, from: Address, to: Address, value: bigint, id = 456n): Event {
  return {
    address: contracts.ctf,
    topics: [
      toEventSelector('TransferSingle(address,address,address,uint256,uint256)'),
      padHex(operator),
      padHex(from),
      padHex(to),
    ],
    data: encodeAbiParameters(parseAbiParameters('uint256, uint256'), [id, value]),
  };
}

function batch(operator: Address, from: Address, to: Address, secondAmount = 0n): Event {
  return {
    address: contracts.ctf,
    topics: [
      toEventSelector('TransferBatch(address,address,address,uint256[],uint256[])'),
      padHex(operator),
      padHex(from),
      padHex(to),
    ],
    data: encodeAbiParameters(parseAbiParameters('uint256[], uint256[]'), [
      [456n, 457n],
      [quantity, secondAmount],
    ]),
  };
}

function fill(
  address: Address,
  legacy: boolean,
  hash: Hex = orderId,
  maker: Address = safe
): Event {
  const topic = legacy
    ? toEventSelector(
        'OrderFilled(bytes32,address,address,uint256,uint256,uint256,uint256,uint256)'
      )
    : toEventSelector(
        'OrderFilled(bytes32,address,address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32)'
      );
  const data = legacy
    ? encodeAbiParameters(parseAbiParameters('uint256,uint256,uint256,uint256,uint256'), [
        0n,
        456n,
        principal,
        quantity,
        fee,
      ])
    : encodeAbiParameters(
        parseAbiParameters('uint8,uint256,uint256,uint256,uint256,bytes32,bytes32'),
        [0, 456n, principal, quantity, fee, zeroHash, zeroHash]
      );
  return { address, topics: [topic, hash, padHex(maker), padHex(address)], data };
}

for (const [index, venue] of buyExchanges.entries()) {
  const legacy = index < 2;
  const asset = legacy ? 'USDC.e' : 'pUSD';
  const collateral = legacy ? contracts.usdcE : contracts.pUsd;
  test(`historical ${asset} purchase on exchange ${index} reconciles actual wallet amounts`, () => {
    const credit = legacy ? quantity - fee : quantity;
    const debit = legacy ? principal : principal + fee;
    const logs = [
      fill(venue, legacy),
      transfer(collateral, safe, venue, debit),
      shares(venue, venue, safe, credit),
      fill(venue, legacy, zeroHash, other),
      transfer(collateral, other, venue, principal),
      shares(venue, venue, other, quantity),
    ];
    // Legacy taker fee rebates can accrue in the same transaction.
    const rebate = legacy ? 125n : 0n;
    if (rebate) logs.push(shares(venue, venue, safe, rebate));
    const expected = { orderId, cost: debit, shares: credit + rebate, grossShares: quantity };
    assert.deepEqual(verifyBuy([receipt(logs)], { ...order, asset }), expected);
    assert.deepEqual(verifyBuy([receipt(logs)], { ...order, asset, orderId: null }), expected);
    assert.deepEqual(verifyBuy([receipt(logs), receipt(logs, 2)], { ...order, asset }), {
      orderId,
      cost: 2n * debit,
      shares: 2n * (credit + rebate),
      grossShares: 2n * quantity,
    });
  });
}

test('recover one canonical order ID from split receipts without a stored ID', () => {
  const venue = contracts.exchange;
  const part = (hash: Hex, n: number) =>
    receipt(
      [
        fill(venue, false, hash),
        shares(venue, venue, safe, quantity),
        transfer(contracts.pUsd, safe, venue, principal + fee),
      ],
      n
    );
  const expected = { ...position, orderId: null };
  const first = part(padHex('0xAB'), 1);
  const decoded: Hex = verifyBuy([first, part(orderId, 2)], expected).orderId;
  assert.equal(decoded, orderId);
  assert.throws(() => verifyBuy([first, part(padHex('0xCD'), 2)], expected), /Unmatched/);
});

test('ambiguous fills, inconsistent debits, missing shares and duplicate receipts cannot enter historical totals', () => {
  const venue = contracts.exchange;
  const received = batch(venue, venue, safe);
  const payment = transfer(contracts.pUsd, safe, venue, principal + fee);
  const purchase = fill(venue, false);
  const ok = receipt([payment, received, purchase]);
  assert.equal(verifyBuy([ok], order).shares, quantity);
  assert.throws(() => verifyBuy([ok, ok], order), /Duplicate/);
  assert.throws(() => verifyBuy([ok], { ...order, orderId: padHex('0xdd') }), /Unmatched/);
  assert.throws(() => verifyBuy([ok], { ...order, tokenId: '457' }));
  assert.throws(() => verifyBuy([ok], { ...order, asset: 'USDC.e' }));
  assert.throws(() => verifyBuy([{ ...ok, status: 'reverted' }], order));
  for (const logs of [
    [payment, received],
    [payment, purchase],
    [received, purchase],
    [payment, received, fill(other, false)],
    [payment, received, fill(venue, true)],
    [payment, received, fill(venue, false, orderId, other)],
    [payment, received, purchase, fill(venue, false, padHex('0xcd'))],
    [payment, received, purchase, transfer(contracts.pUsd, other, safe, 1n)],
    [payment, received, purchase, transfer(contracts.usdcE, other, safe, 1n)],
    [payment, batch(venue, venue, safe, 1n), purchase],
    [payment, shares(venue, venue, safe, quantity - 1n), purchase],
    [payment, shares(venue, venue, safe, quantity, 457n), purchase],
  ])
    assert.throws(() => verifyBuy([receipt(logs)], order));
});

test('USDC.e payouts require the correct direct burn or legacy negative-risk adapter and collateral payer', () => {
  const expected = { ...position, asset: 'USDC.e' };
  const burn = shares(safe, safe, zeroAddress, quantity);
  const payment = transfer(contracts.usdcE, contracts.ctf, safe, quantity);
  const adapter = contracts.negRiskAdapter;
  const sweep = batch(adapter, safe, adapter);
  assert.equal(verifyPayout(receipt([burn, payment]), expected), quantity);
  assert.equal(
    verifyPayout(receipt([sweep, transfer(contracts.usdcE, adapter, safe, quantity)]), expected),
    quantity
  );
  const wrapped = transfer(contracts.usdcE, other, safe, quantity);
  const redemption: Event = {
    address: contracts.ctf,
    topics: [
      toEventSelector('PayoutRedemption(address,address,bytes32,bytes32,uint256[],uint256)'),
      padHex(adapter),
      padHex(other),
      zeroHash,
    ],
    data: encodeAbiParameters(parseAbiParameters('bytes32, uint256[], uint256'), [
      padHex('0xab'),
      [1n, 2n],
      quantity,
    ]),
  };
  assert.equal(verifyPayout(receipt([sweep, redemption, wrapped]), expected), quantity);
  assert.throws(() => verifyPayout(receipt([sweep, wrapped]), expected));
  assert.throws(() => verifyPayout(receipt([burn, wrapped]), expected));
  assert.throws(() => verifyPayout(receipt([burn, payment]), position));
});

for (const adapter of [contracts.collateralAdapter, contracts.negRiskCollateralAdapter]) {
  test(`split via ${adapter} requires the exact share debit before rounding the credit`, () => {
    const redeemed = quantity + 1n;
    const expected = { ...position, splitShares: redeemed };
    const sweep = shares(adapter, safe, adapter, redeemed);
    const pay = (amount: bigint) => transfer(contracts.pUsd, adapter, safe, amount);
    const payout = pay(redeemed / 2n);
    assert.equal(verifyPayout(receipt([sweep, payout]), expected), redeemed / 2n);
    assert.throws(() => verifyPayout(receipt([sweep, payout]), position));
    for (const logs of [
      [sweep, pay(redeemed)],
      [sweep, pay(redeemed / 2n + 1n)],
      [batch(adapter, safe, adapter), payout],
      [sweep, shares(adapter, safe, adapter, 1n, 457n), payout],
      [sweep, transfer(contracts.pUsd, other, safe, redeemed / 2n)],
    ])
      assert.throws(() => verifyPayout(receipt(logs), expected));
  });

  test(`pUSD payout via ${adapter} rejects unrelated cash, positions and partial attribution`, () => {
    const sweep = shares(adapter, safe, adapter, quantity);
    const payment = transfer(contracts.pUsd, adapter, safe, quantity);
    assert.equal(verifyPayout(receipt([sweep, payment]), position), quantity);
    assert.equal(
      verifyPayout(
        receipt([sweep, transfer(contracts.pUsd, zeroAddress, safe, quantity)]),
        position
      ),
      quantity
    );
    for (const logs of [
      [payment],
      [sweep],
      [sweep, transfer(contracts.pUsd, other, safe, quantity)],
      [sweep, transfer(contracts.pUsd, adapter, safe, quantity - 1n)],
      [sweep, payment, transfer(contracts.pUsd, safe, other, 1n)],
      [sweep, payment, transfer(contracts.pUsd, other, safe, 1n)],
      [shares(other, safe, adapter, quantity), payment],
      [shares(adapter, safe, other, quantity), payment],
      [shares(adapter, safe, adapter, quantity, 457n), payment],
    ])
      assert.throws(() => verifyPayout(receipt(logs), position));
  });
}
