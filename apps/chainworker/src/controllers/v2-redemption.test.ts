import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RelayClient } from '@polymarket/builder-relayer-client';
import { deriveSafe } from '@polymarket/builder-relayer-client/dist/builder/derive';
import { getContractConfig } from '@polymarket/builder-relayer-client/dist/config';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  encodeAbiParameters,
  encodeEventTopics,
  erc1155Abi,
  erc20Abi,
  toEventSelector,
  toFunctionSelector,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type Log,
  type TransactionReceipt,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { PendingRound, RoundMember } from '../types/chainworker-db';
import { PolymarketController as market } from './PolymarketController';
import { parseCtfMarket } from './ctf-market';
import { redemptionCall, redemptionTarget } from './ctf-redemption';
import { redeemViaRelay, verifyPosition } from './redemption-attempt';
import { prepareRedemption } from './redemption-relay';

const conditionId = '0x01b879b91842a5dcf08ed5139051d0d9ae000000000000000000000000000000';
const first = BigInt(conditionId);
const second = first + 1n;
const safe = '0x1111111111111111111111111111111111111111';
const owner = '0x2222222222222222222222222222222222222222';
const amount = 1_234_567n;
const word = (n: bigint) => toHex(n, { size: 32 });
const safeHash = word(42n);
const round = {
  conditionId,
  targetOutcome: 'Down',
  targetTokenId: second.toString(),
  outcome: 'Down',
  status: 'RESOLVED',
} as PendingRound;
const member = {
  user: { turnkeySubOrgId: 'test' },
  clubWallet: { polymarketSafeAddress: safe, turnkeyWalletAddress: owner },
  filledShares: amount.toString(),
} as RoundMember;
const protocol = { protocol: 'v2', negRisk: false } as const;
const target = redemptionTarget(protocol, conditionId, round.targetTokenId, member.filledShares);

test('V2 requires matching final payouts and simulates an exact Router call', async (t) => {
  let split = false;
  let payouts = [0n, 1_000_000n];
  let size = 1_000_000n;
  let balance = amount;
  let approved = false;
  let simulated = false;
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    if (!init?.body)
      return Response.json({
        version: 'v2',
        is_50_50_outcome: split,
        closed: true,
        condition_id: conditionId,
        accepting_orders: false,
        neg_risk: false,
        tokens: [
          { token_id: first.toString(), outcome: 'Up', winner: false },
          { token_id: second.toString(), outcome: 'Down', winner: !split },
        ],
      });
    const { id, method, params } = JSON.parse(String(init.body));
    const reply = (result: Hex) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'eth_chainId') return reply('0x89');
    assert.equal(method, 'eth_call');
    const { to, data, from } = params[0];
    if (to.toLowerCase() === contracts.router.toLowerCase()) {
      assert.equal(from, safe);
      assert.equal(data, redemptionCall(conditionId, target).data);
      simulated = true;
      // A failed simulation must stop before any signing or checkpoint.
      return Response.json({
        jsonrpc: '2.0',
        id,
        error: { code: 3, message: 'execution reverted' },
      });
    }
    assert.equal(to.toLowerCase(), contracts.positionManager.toLowerCase());
    switch (data.slice(0, 10)) {
      case toFunctionSelector('getPayout(uint256,uint256)'): {
        assert.equal(params[1], 'finalized');
        assert.equal(BigInt('0x' + data.slice(-64)), size);
        const index = Number(BigInt('0x' + data.slice(10, 74)) - first);
        return reply(word(payouts[index]));
      }
      case toFunctionSelector('balanceOf(address,uint256)'):
        assert.equal(BigInt('0x' + data.slice(-64)), second);
        return reply(word(balance));
      case toFunctionSelector('isApprovedForAll(address,address)'):
        assert.equal('0x' + data.slice(-40), contracts.router.toLowerCase());
        return reply(word(approved ? 1n : 0n));
      default:
        assert.fail('Unexpected contract call');
    }
  });

  const resolve = () => market.fetchMarketResolutionDetails(conditionId);
  const resolution = await resolve();
  assert.equal(resolution.protocol, 'v2');
  assert.equal(market.isWinningResolution(round, resolution), true);
  assert.equal(
    market.isWinningResolution(
      { ...round, targetOutcome: 'Up', targetTokenId: first.toString() },
      resolution
    ),
    false
  );
  for (payouts of [
    [1_000_000n, 0n],
    [0n, 0n],
    [500_000n, 500_000n],
    [1n, 1_000_000n],
  ])
    await assert.rejects(resolve(), /No matching unique/);
  split = true;
  await assert.rejects(resolve(), /No matching Polygon V2 split/);
  payouts = [500_000n, 500_000n];
  const tied = await resolve();
  assert.equal(tied.split, true);
  assert.equal(tied.outcome, '50/50');
  assert.throws(() => market.isWinningResolution(round, tied));
  assert.equal(market.isWinningResolution({ ...round, outcome: '50/50' }, tied), true);
  assert.equal(
    market.isWinningResolution(
      { ...round, outcome: '50/50', targetOutcome: 'Up', targetTokenId: first.toString() },
      tied
    ),
    true
  );
  split = false;
  const redeem = () => market.redeemWinningPosition({ round, member, resolution });
  size = amount;
  payouts = [0n, amount];
  balance = amount + 1n;
  await assert.rejects(redeem(), /conflicts with confirmed shares/);
  balance = amount;
  await assert.rejects(redeem(), /Approve the V2 redemption Router/);
  approved = true;
  await assert.rejects(redeem(), /reverted/);
  assert.ok(simulated);
});

test('Router.redeem uses bytes31, a zero-based outcome and verified shares only', () => {
  for (const index of [0n, 1n]) {
    const id = (first + index).toString();
    const call = redemptionCall(conditionId, redemptionTarget(protocol, conditionId, id, '883'));
    assert.equal(call.to, contracts.router);
    assert.equal(call.value, '0');
    assert.equal(
      call.data,
      toFunctionSelector('redeem(bytes31,uint256,uint256)') +
        conditionId.slice(2) +
        word(index).slice(2) +
        word(883n).slice(2)
    );
  }
  for (const shares of [null, '0', '-1', '1.5'])
    assert.throws(() => redemptionTarget(protocol, conditionId, round.targetTokenId, shares));
  assert.throws(() => redemptionCall(word(second), target));
  assert.throws(() => redemptionTarget(protocol, conditionId, '123', '1'));
  assert.throws(() =>
    redemptionTarget({ ...protocol, protocol: 'v1' }, conditionId, round.targetTokenId, '1')
  );
});

test('relay prepares only the local Router call and binds its Safe hash to nonce and amount', async (t) => {
  const signer = privateKeyToAccount(generatePrivateKey());
  const factory = getContractConfig(137).SafeContracts.SafeFactory;
  const proxy = deriveSafe(signer.address, factory) as Address;
  const relay = {
    chainId: 137,
    relayerUrl: 'https://fixture.invalid',
    signer: {
      getAddress: async () => signer.address,
      signMessage: (raw: Hex) => signer.signMessage({ message: { raw } }),
    },
    builderConfig: { generateBuilderHeaders: async () => ({}) },
  } as unknown as RelayClient;
  const submit = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.href, 'https://fixture.invalid/submit');
    const request = JSON.parse(String(init.body));
    assert.equal(request.proxyWallet, proxy);
    assert.equal(request.nonce, '7');
    assert.equal(request.signatureParams.operation, '0');
    assert.equal(request.signatureParams.gasPrice, '0');
    assert.equal(request.to, contracts.router);
    assert.equal(request.data, redemptionCall(conditionId, target).data);
    return Response.json({ transactionID: 'submitted' });
  });
  const prepare = (nonce: bigint, shares = amount) =>
    prepareRedemption(
      relay,
      proxy,
      conditionId,
      redemptionTarget(protocol, conditionId, round.targetTokenId, shares.toString()),
      nonce,
      'fixture'
    );
  const prepared = await prepare(7n);
  assert.notEqual((await prepare(8n)).safeHash, prepared.safeHash);
  assert.notEqual((await prepare(7n, amount - 1n)).safeHash, prepared.safeHash);
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(await prepared.submit(), 'submitted');
  assert.equal(submit.mock.callCount(), 1);
});

type TestLog = Pick<Log, 'address' | 'topics' | 'data'>;
function transfer(
  operator: Address,
  from: Address,
  to: Address,
  id: bigint,
  value = amount
): TestLog {
  return {
    address: contracts.positionManager,
    topics: encodeEventTopics({
      abi: erc1155Abi,
      eventName: 'TransferSingle',
      args: { operator, from, to },
    }) as Log['topics'],
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [id, value]),
  };
}

function mint(from: Address = zeroAddress, value = amount): TestLog {
  return {
    address: contracts.pUsd,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from, to: safe },
    }) as Log['topics'],
    data: word(value),
  };
}

const success: TestLog = {
  address: safe,
  topics: [toEventSelector('ExecutionSuccess(bytes32,uint256)')],
  data: (safeHash + word(0n).slice(2)) as Hex,
};
const binary = contracts.binaryModule;
const pull = transfer(contracts.router, safe, binary, second);
const burn = transfer(binary, binary, zeroAddress, second);
const attempt = {
  safe: safe as Address,
  safeHash,
  tokenId: round.targetTokenId,
  amount: amount.toString(),
  adapter: contracts.router,
};
const receipt = (...logs: TestLog[]) => ({ status: 'success', logs }) as TransactionReceipt;

test('only explicit final CTF splits are eligible for settlement', () => {
  const data = {
    condition_id: conditionId,
    version: 'v1',
    closed: true,
    neg_risk: false,
    is_50_50_outcome: true,
    accepting_orders: false,
    tokens: [
      { token_id: '12', outcome: 'A', winner: false },
      { token_id: '13', outcome: 'B', winner: false },
    ],
  };
  const parse = (additional: object) =>
    parseCtfMarket(conditionId, { ...data, ...additional }, 'settle');
  assert.equal(parse({}).split, true);
  assert.throws(() => parse({ closed: false }));
  assert.throws(() => parse({ accepting_orders: true }));
  for (const override of [
    { status: 'disputed' },
    { uma_resolution_status: 'proposed' },
    { is_50_50_outcome: false },
  ])
    assert.equal(parse(override).split, undefined);
  assert.throws(() => parse({ tokens: [data.tokens[0], { ...data.tokens[1], winner: true }] }));
  assert.throws(() => parse({ version: undefined }));
  assert.throws(() => parseCtfMarket(conditionId, data, 'buy'));
});

test('split receipts require full position debit and half cash, including odd microshares', () => {
  const half = amount / 2n;
  const credit = mint(zeroAddress, half);
  assert.equal(verifyPosition(receipt(pull, credit, burn, success), attempt, true), half);
  assert.throws(() => verifyPosition(receipt(pull, mint(), burn, success), attempt, true));
  const adapter = contracts.collateralAdapter;
  const ctf = { ...attempt, adapter };
  const debit = (id: bigint) => ({
    ...transfer(adapter, safe, adapter, id),
    address: contracts.ctf,
  });
  const proof = receipt(debit(second), credit, success);
  assert.equal(verifyPosition(proof, ctf, true), half);
  assert.equal(verifyPosition(proof, { ...ctf, amount: null, safeHash: undefined }, true), half);
  assert.throws(() => verifyPosition(proof, ctf));
  assert.throws(() => verifyPosition(proof, { ...ctf, amount: half.toString() }, true));
  assert.throws(() =>
    verifyPosition(receipt(debit(second), debit(first), credit, success), ctf, true)
  );
  assert.throws(() =>
    verifyPosition(receipt(debit(second), mint(zeroAddress, half + 1n), success), ctf, true)
  );
});

test('V2 credits only the exact Safe pull, module burn, pUSD mint and Safe execution', () => {
  const verify = (...logs: TestLog[]) => verifyPosition(receipt(...logs), attempt);
  assert.equal(verify(pull, mint(), burn, success), amount);
  const neg = contracts.negRiskModule;
  const id = second + (1n << 248n);
  assert.equal(
    verifyPosition(
      receipt(
        transfer(contracts.router, safe, neg, id),
        mint(),
        transfer(neg, neg, zeroAddress, id),
        success
      ),
      { ...attempt, tokenId: id.toString() }
    ),
    amount
  );
  assert.throws(() => verify(mint(), burn, success));
  assert.throws(() => verify(pull, mint(), success));
  assert.throws(() => verify(pull, mint(), burn, burn, success));
  assert.throws(() => verify(transfer(owner, safe, binary, second), mint(), burn, success));
  assert.throws(() => verify(pull, mint(), transfer(binary, binary, zeroAddress, first), success));
  assert.throws(() =>
    verify(pull, mint(), transfer(binary, binary, zeroAddress, second, 1n), success)
  );
  assert.throws(() => verify(pull, mint(owner), burn, success));
  assert.throws(() => verify(pull, mint(zeroAddress, 0n), burn, success));
  assert.throws(() =>
    verify(pull, mint(), burn, { ...success, data: (word(43n) + word(0n).slice(2)) as Hex })
  );
  assert.throws(() =>
    verify(pull, mint(), burn, { ...success, data: (safeHash + word(1n).slice(2)) as Hex })
  );
});

test('V2 resumes the exact submitted call without a second signature', async () => {
  const hash = word(77n);
  const checkpoint = {
    ...attempt,
    conditionId,
    metadata: 'redemption:12345678-abcd-abcd-abcd-0123456789ab',
    relayId: 'submitted',
    hash,
  };
  const resume = (redemptionAttempt: RoundMember['redemptionAttempt']) =>
    redeemViaRelay({
      round,
      member: { ...member, redemptionAttempt },
      safe,
      target,
      nonce: null,
      positionBalance: null,
      relay: {} as RelayClient,
      getReceipt: async (tx) => {
        assert.equal(tx, hash);
        return receipt(pull, mint(), burn, success);
      },
    });
  assert.equal((await resume(checkpoint)).payoutAmount, amount.toString());
  await assert.rejects(resume({ ...checkpoint, amount: '1' }), /checkpoint/);
  await assert.rejects(resume({ ...checkpoint, safeHash: undefined }), /checkpoint/);
  await assert.rejects(resume({ ...checkpoint, safeHash: word(2n) }), /execution/);
  await assert.rejects(
    resume({ ...checkpoint, adapter: contracts.collateralAdapter }),
    /pending redemption/
  );
});
