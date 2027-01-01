import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  ClobClient,
  SignatureTypeV2,
  type OpenOrder,
  type Trade,
} from '@polymarket/clob-client-v2';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  encodeAbiParameters,
  padHex,
  parseAbiParameters,
  toEventSelector,
  toHex,
  zeroHash,
  type Log,
  type TransactionReceipt,
} from 'viem';
import { authorizedBuyDigest, type BuyAuthorization } from './buy-authorization';
import { restrictClobTransport } from './clob-transport';
import { reconcileBuy } from './ctf-fill';
import { parseCtfMarket } from './ctf-market';
import { assertBuyScope, submitCtfBuy } from './ctf-order';

const conditionId = '0x01b879b91842a5dcf08ed5139051d0d9ae000000000000000000000000000000';
const safe = '0x1111111111111111111111111111111111111111';
const owner = '0x2222222222222222222222222222222222222222';
const orderId = padHex('0x42');
const builderCode = padHex('0xba');
const tokens = ['Up', 'Down'].map((outcome, index) => ({
  token_id: String(BigInt(conditionId) + BigInt(index)),
  outcome,
  winner: false,
}));
const tokenId = tokens[1].token_id;
const raw = {
  version: 'v2',
  condition_id: conditionId,
  neg_risk: false,
  closed: false,
  accepting_orders: true,
  taker_base_fee: 1000,
  tokens,
};
const market = parseCtfMarket(conditionId, raw, 'buy');

function setFlag(t: TestContext, value: string) {
  const previous = process.env.AGENT_PROTOCOL_V2;
  process.env.AGENT_PROTOCOL_V2 = value;
  t.after(() => {
    if (previous == null) delete process.env.AGENT_PROTOCOL_V2;
    else process.env.AGENT_PROTOCOL_V2 = previous;
  });
}

test('V2 requires canonical positions, explicit version, enabled worker, agent scope and reservation', (t) => {
  setFlag(t, 'false');
  for (const op of ['buy', 'settle'] as const) {
    for (const diff of [
      { version: undefined },
      { version: 'v1' },
      { version: 'v3' },
      { neg_risk: true },
      { tokens: tokens.slice().reverse() },
      { tokens: [tokens[0], { ...tokens[1], token_id: '123' }] },
      { tokens: [tokens[0], { ...tokens[1], token_id: '0' + tokenId }] },
      { is_50_50_outcome: true },
    ]) {
      assert.throws(() => parseCtfMarket(conditionId, { ...raw, ...diff }, op));
    }
  }
  assert.throws(() => assertBuyScope(market, 1_100_000n, true, 'v2'));
  process.env.AGENT_PROTOCOL_V2 = 'true';
  assert.throws(() => assertBuyScope(market, 1_100_000n, false, 'v2'));
  assert.throws(() => assertBuyScope(market, 1_100_000n, true));
  assert.throws(() => assertBuyScope(market, 1_100_000n, true, 'v1'));
  assert.throws(() => assertBuyScope(market, 1_100_001n, true, 'v2'));
  assertBuyScope(market, 1_100_000n, true, 'v2');
});

const negRiskId = '0x0257a4e4808032cb2cff9a3c6d080c5a03001e00000000000000000000001a00';
const negativeRiskMarket = parseCtfMarket(
  negRiskId,
  {
    ...raw,
    condition_id: negRiskId,
    neg_risk: true,
    taker_base_fee: 0,
    tokens: tokens.map((token, i) => ({
      ...token,
      token_id: String(BigInt(negRiskId) + BigInt(i)),
    })),
  },
  'buy'
);
const legacyMarket = parseCtfMarket(
  conditionId,
  {
    ...raw,
    version: 'v1',
    tokens: tokens.map((token, i) => ({ ...token, token_id: String(i + 1) })),
  },
  'buy'
);

for (const scheduledMarket of [
  legacyMarket,
  { ...legacyMarket, negRisk: true },
  market,
  negativeRiskMarket,
]) {
  const { protocol, conditionId, negRisk, takerBaseFee } = scheduledMarket;
  test(`scheduled ${protocol} negative-risk=${negRisk} uses the pinned SDK, FOK and 1 pUSD principal`, async (t) => {
    setFlag(t, 'true');
    const v2 = protocol === 'v2';
    const id = scheduledMarket.tokens[1].tokenId;
    const steps: string[] = [];
    let allowance = '1100000';
    let balance = '1100000';
    let adapterAllowance = '1100000';
    let quoteVersion: string = protocol;
    let bookId = id;
    let exponent = 1;
    let builderBps = 100;
    let digest = '';
    t.mock.method(globalThis, 'fetch', async (url: URL | string, options: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/api/geoblock') return Response.json({ blocked: false, country: 'MX' });
      if (pathname.startsWith('/balance-allowance')) {
        assert.equal(searchParams.get('signature_type'), String(SignatureTypeV2.POLY_GNOSIS_SAFE));
        const asset = searchParams.get('asset_type');
        if (asset === 'CONDITIONAL-V2') assert.equal(searchParams.get('token_id'), id);
        if (pathname.endsWith('/update')) {
          steps.push(String(asset));
          return new Response('');
        }
        steps.push('balance');
        assert.equal(asset, 'COLLATERAL');
        return Response.json({
          balance,
          allowances: {
            [contracts.exchangeV3.toLowerCase()]: v2 ? allowance : '0',
            [contracts.exchange.toLowerCase()]: !v2 && !negRisk ? allowance : '0',
            [contracts.negRiskExchange.toLowerCase()]: !v2 && negRisk ? allowance : '0',
            [contracts.negRiskAdapter]: adapterAllowance,
          },
        });
      }
      if (pathname === '/clob-markets/' + conditionId) {
        steps.push('quote');
        return Response.json({
          c: conditionId,
          v: quoteVersion,
          ao: true,
          mts: 0.01,
          nr: negRisk || undefined,
          tbf: takerBaseFee || undefined,
          fd: takerBaseFee || exponent !== 1 ? { r: 0.05, e: exponent, to: true } : undefined,
          t: scheduledMarket.tokens.map(({ tokenId, outcome }) => ({ t: tokenId, o: outcome })),
        });
      }
      if (pathname === '/book') {
        steps.push('book');
        assert.equal(searchParams.get('token_id'), id);
        return Response.json({
          asset_id: bookId,
          market: conditionId,
          neg_risk: negRisk,
          version: v2 ? protocol : undefined,
          asks: [{ price: '0.50', size: '2' }],
        });
      }
      if (pathname === '/fees/builder-fees/' + builderCode)
        return Response.json({
          builder_maker_fee_rate_bps: 0,
          builder_taker_fee_rate_bps: builderBps,
        });
      assert.equal(pathname, '/order');
      steps.push('post');
      assert.equal(options.method, 'POST');
      const payload = JSON.parse(String(options.body));
      assert.equal(payload.order.tokenId, id);
      assert.equal(payload.order.makerAmount, '1000000');
      assert.equal(payload.order.takerAmount, '2000000');
      assert.equal(payload.orderType, 'FOK');
      return Response.json({ success: true, orderID: digest, status: 'matched', tradeIDs: ['t1'] });
    });
    const submit = () => {
      const buy: BuyAuthorization = {
        safe,
        tokenId: id,
        budget: 1_000_000n,
        negRisk,
        ...(v2 ? { protocol: 'v2' as const, conditionId } : { protocol: 'v1' as const }),
      };
      const client = restrictClobTransport(
        new ClobClient({
          host: 'https://clob.invalid',
          chain: 137,
          funderAddress: safe,
          builderConfig: { builderCode },
          signatureType: SignatureTypeV2.POLY_GNOSIS_SAFE,
          creds: { key: 'unused', secret: 'dGVzdA==', passphrase: 'unused' },
          signer: {
            getAddress: async () => owner,
            _signTypedData: async (domain, types, message) => {
              steps.push('sign');
              assert.equal(domain.version, v2 ? '3' : '2');
              assert.equal(
                domain.verifyingContract,
                v2 ? contracts.exchangeV3 : negRisk ? contracts.negRiskExchange : contracts.exchange
              );
              digest = authorizedBuyDigest(buy, owner, builderCode, domain, types, message);
              for (const mismatch of [
                { version: v2 ? '2' : '3' },
                { verifyingContract: v2 ? contracts.exchange : contracts.exchangeV3 },
              ]) {
                assert.throws(() =>
                  authorizedBuyDigest(
                    buy,
                    owner,
                    builderCode,
                    { ...domain, ...mismatch },
                    types,
                    message
                  )
                );
              }
              assert.throws(() =>
                authorizedBuyDigest(buy, owner, builderCode, domain, types, {
                  ...message,
                  makerAmount: '1000001',
                })
              );
              return '0x' + 'ab'.repeat(65);
            },
          },
        }),
        scheduledMarket
      );
      return submitCtfBuy(client, {
        scheduledMarket,
        tokenId: id,
        amount: 1.1,
        negRisk,
        targetOutcome: 'Down',
        beforeSubmit: async () => {
          steps.push('claim');
        },
      });
    };
    assert.equal((await submit()).orderId, digest);
    assert.deepEqual(steps, [
      'COLLATERAL',
      ...(v2 ? ['CONDITIONAL-V2'] : []),
      'balance',
      'quote',
      'book',
      'sign',
      'claim',
      'post',
    ]);
    steps.length = 0;
    balance = '0';
    await assert.rejects(submit(), /CLOB pUSD balance/);
    balance = '1100000';
    allowance = '1099999';
    await assert.rejects(submit(), /allowance/);
    allowance = '1100000';
    if (!v2 && negRisk) {
      adapterAllowance = '0';
      await assert.rejects(submit(), /allowance/);
      adapterAllowance = '1100000';
    }
    assert.ok(!steps.some((step) => ['quote', 'sign', 'claim', 'post'].includes(step)));
    quoteVersion = v2 ? 'v1' : 'v2';
    await assert.rejects(submit(), /quote/);
    quoteVersion = protocol;
    exponent = 0;
    await assert.rejects(submit(), /taker fee/);
    exponent = 1;
    bookId = '42';
    await assert.rejects(submit());
    assert.ok(!steps.includes('sign'));
    bookId = id;
    builderBps = 101;
    await assert.rejects(submit(), /builder fee/);
    assert.ok(!steps.includes('claim') && !steps.includes('post'));
  });
}

test('ExchangeV3 fills require exact PositionManager credit, fee-inclusive pUSD debit and budget', async (t) => {
  setFlag(t, 'false');
  const hash = padHex('0x99');
  const shared = { maker_address: safe, market: conditionId, asset_id: tokenId, side: 'BUY' };
  const client = {
    getOrder: async () =>
      ({
        ...shared,
        id: orderId,
        order_type: 'FOK',
        status: 'MATCHED',
        size_matched: '2',
        price: '0.5',
        associate_trades: ['t1'],
      }) as OpenOrder,
    getTrades: async () => [
      {
        ...shared,
        id: 't1',
        taker_order_id: orderId,
        trader_side: 'TAKER',
        size: '2',
        status: 'CONFIRMED',
        transaction_hash: hash,
      } as Trade,
    ],
  };
  type Entry = Pick<Log, 'address' | 'topics' | 'data'>;
  const fill: Entry = {
    address: contracts.exchangeV3,
    topics: [
      toEventSelector(
        'OrderFilled(bytes32,address,address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32)'
      ),
      orderId,
      padHex(safe),
      padHex(contracts.exchangeV3),
    ],
    data: encodeAbiParameters(
      parseAbiParameters('uint8,uint256,uint256,uint256,uint256,bytes32,bytes32'),
      [0, BigInt(tokenId), 1_000_000n, 2_000_000n, 25_000n, zeroHash, zeroHash]
    ),
  };
  const debit: Entry = {
    address: contracts.pUsd,
    topics: [
      toEventSelector('Transfer(address,address,uint256)'),
      padHex(safe),
      padHex(contracts.exchangeV3),
    ],
    data: toHex(1_025_000n, { size: 32 }),
  };
  const credit: Entry = {
    address: contracts.positionManager,
    topics: [
      toEventSelector('TransferSingle(address,address,address,uint256,uint256)'),
      padHex(contracts.exchangeV3),
      padHex(contracts.exchangeV3),
      padHex(safe),
    ],
    data: encodeAbiParameters(parseAbiParameters('uint256,uint256'), [BigInt(tokenId), 2_000_000n]),
  };
  const reconcile = (logs: Entry[], commitAmount = '1100000') =>
    reconcileBuy(
      client,
      { conditionId, targetTokenId: tokenId },
      { orderId, orderDigest: orderId, orderTradeIds: ['t1'], commitAmount },
      safe,
      async () => ({ status: 'success', transactionHash: hash, logs }) as TransactionReceipt
    );
  const result = await reconcile([fill, debit, credit]);
  const original = await client.getOrder();
  const [trade] = await client.getTrades();
  // Real CLOB order detail omits the optional trade list.
  const withoutList = { ...original };
  Reflect.deleteProperty(withoutList, 'associate_trades');
  client.getOrder = async () => withoutList;
  const readFeed = t.mock.method(
    client,
    'getTrades',
    async ({
      id,
      market,
      maker_address,
    }: {
      id?: string;
      market?: string;
      maker_address?: string;
    }) => {
      assert.equal(maker_address, safe);
      if (id) {
        assert.equal(id, 't1');
        return [trade];
      }
      assert.equal(market, conditionId);
      return [{ ...trade, id: 'other', taker_order_id: padHex('0xcc') }, trade];
    }
  );
  assert.deepEqual(await reconcile([fill, debit, credit]), result);
  assert.equal(readFeed.mock.callCount(), 2);
  client.getOrder = async () => original;
  assert.equal(result?.status, 'confirmed');
  assert.equal(result.cost, 1_025_000n);
  assert.equal(result.shares, 2_000_000n);
  await assert.rejects(
    reconcile([{ ...fill, address: contracts.exchange }, debit, credit]),
    /Conflicting/
  );
  await assert.rejects(reconcile([fill, debit, { ...credit, address: contracts.ctf }]), /credit/);
  await assert.rejects(reconcile([fill, credit]), /debit/);
  await assert.rejects(reconcile([fill, credit, debit], '1024999'), /reservation/);
});
