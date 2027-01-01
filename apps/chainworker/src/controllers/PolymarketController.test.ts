import { authorizedBuyDigest } from './buy-authorization';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, AssetType, OrderType, Side, SignatureTypeV2 } from '@polymarket/clob-client-v2';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import { utils } from 'ethers';
import {
  encodeAbiParameters,
  padHex,
  toEventSelector,
  toFunctionSelector,
  toHex,
  zeroHash,
  type Address,
  type Log,
} from 'viem';
import { PolymarketController } from './PolymarketController';
import { assertCtfOutcome, parseCtfMarket } from './ctf-market';
import { BelowMinimumBuyError, cancellationReason, NoFillError, submitCtfBuy } from './ctf-order';
import { assertWorkerCanBuy, OrderEligibilityError } from './order-eligibility';
import { ctfRedemption, redeemedPusd } from './ctf-redemption';

const conditionId = '0x' + 'aa'.repeat(32);
const orderId = '0x' + 'bb'.repeat(32);
const safe = '0x1111111111111111111111111111111111111111';
const owner = '0x2222222222222222222222222222222222222222';
const closed = {
  condition_id: conditionId,
  closed: true,
  accepting_orders: false,
  neg_risk: true,
  tokens: [
    { token_id: '123', outcome: 'Yes', winner: false, price: 0 },
    { token_id: '456', outcome: 'No', winner: true, price: 1 },
  ],
};

test('a losing Yes in a CTF negative-risk market is finalized only with an explicit winner', async (t) => {
  let first = 0;
  let second = 1;
  let loser = 123;
  let negRisk = true;
  let split = false;
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    if (!init?.body && split)
      return Response.json({
        ...closed,
        neg_risk: negRisk,
        version: 'v1',
        is_50_50_outcome: true,
        tokens: closed.tokens.map((t) => ({ ...t, winner: false, price: 0.5 })),
      });
    if (!init?.body) return Response.json({ ...closed, neg_risk: negRisk });
    const { method, id, params } = JSON.parse(String(init.body));
    if (method === 'eth_chainId') return Response.json({ id, jsonrpc: '2.0', result: '0x89' });
    assert.equal(method, 'eth_call');
    assert.equal(params[1], 'finalized');
    const { to, data } = params[0];
    const selector = data.slice(0, 10);
    const wrapped = padHex('0xab', { size: 20 });
    let result;
    if (selector === toFunctionSelector('wcol()')) {
      assert.equal(to.toLowerCase(), contracts.negRiskAdapter.toLowerCase());
      assert.ok(negRisk);
      result = padHex(wrapped, { size: 32 });
    } else {
      assert.equal(to.toLowerCase(), contracts.ctf.toLowerCase());
      const arg = Number(BigInt('0x' + data.slice(-64)));
      const word = (n: number) => toHex(n, { size: 32 });
      switch (selector) {
        case toFunctionSelector('getOutcomeSlotCount(bytes32)'):
          result = word(2);
          break;
        case toFunctionSelector('payoutDenominator(bytes32)'):
          result = word(first + second);
          break;
        case toFunctionSelector('payoutNumerators(bytes32,uint256)'):
          result = word(arg ? second : first);
          break;
        case toFunctionSelector('getCollectionId(bytes32,bytes32,uint256)'):
          result = word(arg);
          break;
        case toFunctionSelector('getPositionId(address,bytes32)'):
          assert.equal(
            '0x' + data.slice(34, 74),
            negRisk ? wrapped : contracts.usdcE.toLowerCase()
          );
          result = word(arg === 1 ? loser : 456);
          break;
        default:
          assert.fail('Unexpected contract read');
      }
    }
    return Response.json({ id, jsonrpc: '2.0', result });
  });
  const resolution = await PolymarketController.fetchMarketResolutionDetails(conditionId);
  assert.equal(resolution.outcome, 'No');
  const round = {
    targetTokenId: '123',
    targetOutcome: 'Yes',
    outcome: null,
    status: 'RESOLVED' as const,
  };
  assert.equal(PolymarketController.isWinningResolution(round, resolution), false);
  assert.throws(() =>
    PolymarketController.isWinningResolution({ ...round, outcome: 'Yes' }, resolution)
  );
  assert.throws(() => assertCtfOutcome(resolution.tokens, '999', 'No'));
  assert.throws(() => assertCtfOutcome(resolution.tokens, '456', 'Yes'));
  negRisk = false;
  const read = () => PolymarketController.fetchMarketResolutionDetails(conditionId);
  assert.equal((await read()).outcome, 'No');
  loser = 999;
  await assert.rejects(read(), /does not match/);
  loser = 123;
  second = 0;
  await assert.rejects(read(), /No unique/);
  first = 1;
  await assert.rejects(read(), /does not match/);
  second = 1;
  await assert.rejects(read(), /No unique/);
  split = true;
  const tied = await read();
  assert.equal(tied.split, true);
  assert.throws(() => PolymarketController.isWinningResolution(round, tied));
  assert.throws(() =>
    PolymarketController.isWinningResolution({ ...round, outcome: '50/50 ' }, tied)
  );
  assert.equal(
    PolymarketController.isWinningResolution({ ...round, status: 'SETTLED' }, tied),
    true
  );
  assert.equal(
    PolymarketController.isWinningResolution(
      { ...round, status: 'SETTLED', targetTokenId: '456', targetOutcome: 'No' },
      tied
    ),
    true
  );
  loser = 999;
  await assert.rejects(read(), /Split tokens/);
  loser = 123;
  first = 2;
  await assert.rejects(read(), /No confirmed equal/);
});

test('market lookups distinguish HTTP errors from unresolved markets', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('bad request', { status: 429 }));
  await assert.rejects(PolymarketController.fetchMarketResolution(conditionId), /HTTP 429/);
});

test('only explicit CTF v1 markets may be traded, even with padded condition IDs', () => {
  assert.throws(() => parseCtfMarket(conditionId, closed, 'buy'));
  assert.throws(() => parseCtfMarket(conditionId, { ...closed, version: 'v2' }, 'buy'));
  assert.doesNotThrow(() => parseCtfMarket(conditionId, { ...closed, version: 'v1' }, 'buy'));
});

test('do not infer a winner from close, trading prices, dispute or ambiguous results', () => {
  const tokens = closed.tokens.map((token) => ({ ...token, winner: false }));
  assert.equal(parseCtfMarket(conditionId, { ...closed, tokens }, 'settle').winner, null);
  assert.equal(
    parseCtfMarket(conditionId, { ...closed, status: 'disputed' }, 'settle').winner,
    null
  );
  assert.equal(parseCtfMarket(conditionId, { ...closed, closed: false }, 'settle').winner, null);
  assert.throws(() => parseCtfMarket(conditionId, { ...closed, is_50_50_outcome: true }, 'settle'));
  assert.throws(() =>
    parseCtfMarket(
      conditionId,
      {
        ...closed,
        tokens: tokens.map((token) => ({ ...token, winner: true })),
      },
      'settle'
    )
  );
  assert.throws(() => parseCtfMarket(conditionId, { ...closed, version: 'v2' }, 'settle'));
  assert.throws(() => parseCtfMarket(conditionId.slice(0, -2), closed, 'settle'));
  assert.throws(() => parseCtfMarket(zeroHash, closed, 'settle'));
});

test('blocked and uncertain locations reject new orders without revealing raw responses', async (t) => {
  const checks = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('sensitive network detail');
  });
  assert.equal(checks.mock.callCount(), 0);
  await assert.rejects(assertWorkerCanBuy(), {
    message: 'Unable to verify Polymarket order eligibility',
  });
  for (const response of [
    Response.json({ blocked: true, country: 'CA', region: 'QC', ip: 'sensitive IP' }),
    Response.json({ blocked: false, country: 'CA', region: 'QC' }),
    Response.json({ blocked: false, country: 'CA' }),
    Response.json({ blocked: 'false', country: 'DE' }),
    Response.json({ blocked: false, country: 'DE' }, { status: 503 }),
    Response.json({ error: 'sensitive server error' }),
    new Response('sensitive invalid JSON'),
  ]) {
    checks.mock.mockImplementationOnce(async () => response);
    await assert.rejects(assertWorkerCanBuy(), (error: unknown) => {
      assert.ok(error instanceof OrderEligibilityError);
      assert.doesNotMatch(error.message, /sensitive|IP/);
      return true;
    });
  }
  checks.mock.mockImplementationOnce(async () => Response.json({ blocked: false, country: 'DE' }));
  await assertWorkerCanBuy();
});

test('under-minimum BUY can reverse only a completely unsubmitted round', () => {
  const error = new BelowMinimumBuyError();
  const untouched = { orderId: null, orderStatus: null };
  assert.match(cancellationReason(error, [untouched], false) ?? '', /below 1 pUSD/);
  assert.equal(cancellationReason(error, [untouched], true), null);
  assert.equal(
    cancellationReason(error, [untouched, { orderId, orderStatus: 'matched' }], false),
    null
  );
  assert.equal(
    cancellationReason(error, [{ orderId: null, orderStatus: 'SUBMITTING' }], false),
    null
  );
  assert.equal(cancellationReason(new Error('timeout'), [untouched], true), null);
  assert.match(
    cancellationReason(new NoFillError(), [untouched], true) ?? '',
    /No fillable liquidity/
  );
});

for (const negRisk of [false, true]) {
  test(`CLOB V2 signs a Safe-funded FOK with the correct exchange (negative risk ${negRisk})`, async (t) => {
    const geo = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      assert.equal(url, 'https://polymarket.com/api/geoblock');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal);
      return Response.json({ blocked: false, country: 'DE' });
    });
    // Use the installed SDK's actual builder offline. No key or remote signer is used.
    const client = PolymarketController.buildClient({
      signer: {
        getAddress: async () => owner,
        _signTypedData: async (domain, types, message) => {
          assert.equal(domain.chainId, 137);
          assert.equal(domain.version, '2');
          assert.equal(
            domain.verifyingContract,
            negRisk ? contracts.negRiskExchange : contracts.exchange
          );
          assert.equal(message.maker, safe);
          assert.equal(message.signer, owner);
          assert.equal(message.signatureType, SignatureTypeV2.POLY_GNOSIS_SAFE);
          assert.equal(message.makerAmount, '2000000');
          const buy = { safe, tokenId: '123', budget: 2000000n, negRisk } as const;
          const digest = authorizedBuyDigest(buy, owner, undefined, domain, types, message);
          assert.equal(digest, utils._TypedDataEncoder.hash(domain, types, message));
          for (const changed of [
            { chainId: 1 },
            { verifyingContract: safe },
            { name: 'Other' },
            { version: '1' },
            { salt: zeroHash },
          ]) {
            assert.throws(
              () =>
                authorizedBuyDigest(
                  buy,
                  owner,
                  undefined,
                  { ...domain, ...changed },
                  types,
                  message
                ),
              /unauthorized/
            );
          }
          for (const changed of [
            { side: 1 },
            { tokenId: '456' },
            { maker: owner },
            { signer: safe },
            { makerAmount: '2000001' },
            { takerAmount: '1' },
            { signatureType: 0 },
            { builder: orderId },
            { metadata: orderId },
          ]) {
            assert.throws(
              () =>
                authorizedBuyDigest(buy, owner, undefined, domain, types, {
                  ...message,
                  ...changed,
                }),
              /unauthorized/
            );
          }
          assert.throws(
            () =>
              authorizedBuyDigest(
                buy,
                owner,
                undefined,
                domain,
                { Order: types.Order.slice(1) },
                message
              ),
            /unauthorized/
          );
          assert.throws(
            () =>
              authorizedBuyDigest(buy, owner, undefined, domain, types, {
                ...message,
                makerAmount: '970000',
              }),
            BelowMinimumBuyError
          );

          return '0x' + '00'.repeat(65);
        },
      },
      funderAddress: safe,
      creds: { key: 'test', secret: 'test', passphrase: 'test' },
    });

    const steps: string[] = [];
    const response = {
      orderID: orderId,
      success: true,
      errorMsg: '',
      status: 'matched',
      makingAmount: '2',
      takingAmount: '4',
    };
    const mock: Parameters<typeof submitCtfBuy>[0] = {
      async updateBalanceAllowance(params) {
        assert.equal(params?.asset_type, AssetType.COLLATERAL);
        steps.push('refresh');
      },
      async createMarketOrder(order, options) {
        assert.equal(order.orderType, OrderType.FOK);
        assert.equal(order.side, Side.BUY);
        assert.equal(options?.version, 2);
        assert.equal(options?.negRisk, negRisk);
        steps.push('sign');
        return client.orderBuilder.buildMarketOrder(
          { ...order, price: 0.5 },
          { tickSize: '0.01', negRisk },
          options?.version
        );
      },
      async postOrder(_signed, orderType) {
        assert.equal(orderType, OrderType.FOK);
        steps.push('submit');
        return response;
      },
    };
    const params = {
      tokenId: '123',
      amount: 2,
      targetOutcome: 'Yes',
      negRisk,
      beforeSubmit: async () => {
        steps.push('claim');
      },
    };
    const result = await submitCtfBuy(mock, params);
    assert.equal(result.orderId, orderId);
    assert.equal(result.orderStatus, 'matched');
    assert.deepEqual(steps, ['refresh', 'sign', 'claim', 'submit']);
    steps.length = 0;
    geo.mock.mockImplementationOnce(async () =>
      Response.json({ blocked: true, country: 'CA', region: 'QC' })
    );
    await assert.rejects(submitCtfBuy(mock, params), OrderEligibilityError);
    assert.deepEqual(steps, []);
    assert.equal(geo.mock.callCount(), 2);
    const withMakerAmount = (makerAmount: string) => ({
      ...mock,
      createMarketOrder: async (...args: Parameters<typeof mock.createMarketOrder>) => ({
        ...(await mock.createMarketOrder(...args)),
        makerAmount,
      }),
    });
    await assert.rejects(submitCtfBuy(withMakerAmount('970000'), params), BelowMinimumBuyError);
    await assert.rejects(
      submitCtfBuy(withMakerAmount('0.97'), params),
      /invalid signed BUY amount/
    );
    assert.deepEqual(steps, ['refresh', 'sign', 'refresh', 'sign']);
    await submitCtfBuy(withMakerAmount('1000000'), params);
    assert.deepEqual(steps.slice(-2), ['claim', 'submit']);
    await assert.rejects(
      submitCtfBuy({ ...mock, postOrder: async () => ({ ...response, orderID: 'bad' }) }, params),
      /confirmation/
    );
    await assert.rejects(
      submitCtfBuy(
        {
          ...mock,
          postOrder: async () => {
            throw new ApiError('no match', 400);
          },
        },
        params
      ),
      NoFillError
    );
    await assert.rejects(
      submitCtfBuy(
        {
          ...mock,
          postOrder: async () => {
            throw new ApiError('no match', 502);
          },
        },
        params
      ),
      /verify exchange state/
    );
    for (const [message, status, definite] of [
      ['not enough balance / allowance', 400, true],
      [
        'not enough balance / allowance: the allowance is not enough -> spender: 0x1, missing approvals: 0x2',
        400,
        true,
      ],
      ['Invalid order payload', 400, true],
      ['not enough balance / allowance', 502, false],
      ['Invalid order payload: duplicate', 400, false],
      ['order already exists', 400, false],
    ] as const) {
      await assert.rejects(
        submitCtfBuy(
          {
            ...mock,
            postOrder: async () => {
              throw new ApiError(message, status);
            },
          },
          params
        ),
        definite ? NoFillError : /verify exchange state/
      );
    }
    const message = 'not enough balance / allowance';
    for (const [cause, detail] of [
      [
        new ApiError('not enough balance / allowance: private text', 400),
        'HTTP 400, balance or allowance',
      ],
      [new ApiError('order 123 is invalid. Duplicated.', 400), 'HTTP 400, duplicate'],
      [new ApiError('private text', 503), 'HTTP 503'],
      [new DOMException('private text', 'TimeoutError'), 'timeout or abort'],
      [new TypeError('private text'), 'transport or client error'],
    ] as const) {
      let posts = 0;
      await assert.rejects(
        submitCtfBuy(
          {
            ...mock,
            postOrder: async () => {
              posts++;
              throw cause;
            },
          },
          params
        ),
        {
          message: `CLOB order submission uncertain (${detail}), verify exchange state before retry`,
        }
      );
      assert.equal(posts, 1);
    }
    for (const extra of [
      { orderID: orderId },
      { tradeIDs: ['fill'] },
      { status: 'matched' },
      { transactionsHashes: [orderId] },
      { makingAmount: '1' },
      { takingAmount: '2' },
      { success: true },
    ]) {
      const error = new ApiError(message, 400, { error: message, status: 400, ...extra });
      await assert.rejects(
        submitCtfBuy(
          {
            ...mock,
            postOrder: async () => {
              throw error;
            },
          },
          params
        ),
        /verify exchange state/
      );
    }
    await assert.rejects(
      submitCtfBuy(
        {
          ...mock,
          postOrder: async () => {
            throw new ApiError(message, 400, { error: message, status: 400 });
          },
        },
        params
      ),
      NoFillError
    );
    await assert.rejects(
      submitCtfBuy(
        {
          ...mock,
          postOrder: async () => ({
            ...response,
            success: false,
            orderID: '',
            errorMsg: 'no match',
            tradeIDs: ['trade'],
          }),
        },
        params
      ),
      /verify exchange state/
    );
    steps.length = 0;
    await assert.rejects(
      submitCtfBuy(mock, {
        ...params,
        beforeSubmit: async () => {
          throw new Error('claimed');
        },
      }),
      /claimed/
    );
    assert.deepEqual(steps, ['refresh', 'sign']);
  });

  test(`redeem both CTF outcomes through the pUSD adapter (negative risk ${negRisk})`, () => {
    const call = ctfRedemption(conditionId, negRisk);
    assert.equal(
      call.to,
      negRisk ? contracts.negRiskCollateralAdapter : contracts.collateralAdapter
    );
    const abi = new utils.Interface([
      'function redeemPositions(address,bytes32,bytes32,uint256[])',
    ]);
    assert.equal(
      call.data,
      abi.encodeFunctionData('redeemPositions', [contracts.pUsd, zeroHash, conditionId, [1, 2]])
    );
  });
}

test('receipts must contain an exact pUSD payout to the intended Safe', () => {
  function transfer(address: Address, to: Address): Log<bigint, number, false> {
    return {
      address,
      topics: [
        toEventSelector('Transfer(address,address,uint256)'),
        zeroHash,
        padHex(to, { size: 32 }),
      ],
      data: encodeAbiParameters([{ type: 'uint256' }], [500n]),
      blockHash: zeroHash,
      blockNumber: 1n,
      transactionHash: zeroHash,
      transactionIndex: 0,
      logIndex: 0,
      removed: false,
    };
  }
  const logs = [transfer(contracts.usdcE, safe), transfer(contracts.pUsd, owner)];
  assert.throws(() => redeemedPusd({ status: 'success', logs }, safe, 500n));
  logs.push(transfer(contracts.pUsd, safe));
  assert.equal(redeemedPusd({ status: 'success', logs }, safe, 500n), 500n);
  assert.throws(() => redeemedPusd({ status: 'reverted', logs }, safe, 500n));
  assert.throws(() => redeemedPusd({ status: 'success', logs }, safe, 501n));
});

test('the installed SDK cannot follow authenticated redirects, retry a timeout or send a second POST', async (t) => {
  const client = PolymarketController.buildClient({
    signer: { getAddress: async () => owner, _signTypedData: async () => '0x' + '00'.repeat(65) },
    funderAddress: safe,
    creds: { key: 'fixture', secret: 'dGVzdA==', passphrase: 'fixture' },
  });
  const signed = await client.orderBuilder.buildMarketOrder(
    { tokenID: '123', amount: 2, price: 0.5, side: Side.BUY, orderType: OrderType.FOK },
    { tickSize: '0.01', negRisk: false },
    2
  );
  const requests = t.mock.method(globalThis, 'fetch', async (input: URL, options: RequestInit) => {
    assert.equal(input.origin, 'https://clob.polymarket.com');
    assert.ok(options.signal);
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).get('POLY_API_KEY'), 'fixture');
    if (options.method === 'POST') {
      assert.equal(input.pathname, '/order');
      assert.equal(JSON.parse(String(options.body)).orderType, 'FOK');
      throw new DOMException('timeout', 'TimeoutError');
    }
    return new Response(null, { status: 307, headers: { location: 'https://different.invalid' } });
  });
  await assert.rejects(client.getOrder(orderId), { status: 307 });
  await assert.rejects(client.getTrades({ id: 'trade', maker_address: safe }, true), {
    status: 307,
  });
  await assert.rejects(client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL }), {
    status: 307,
  });
  await assert.rejects(client.postOrder(signed, OrderType.FOK), { name: 'TimeoutError' });
  assert.equal(requests.mock.callCount(), 4);
});
