import {
  POLYMARKET_CONTRACTS as contracts,
  v2OutcomeIndex,
} from '@prediction-club/shared/polymarket-contracts';
import {
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
  type Transport,
  type TransactionReceipt,
} from 'viem';
import { polygon } from 'viem/chains';
import { assertCtfCondition } from './ctf-market';
import { payoutForShares } from '../worker-state';

const conditionAbi = parseAbi([
  'function getOutcomeSlotCount(bytes32) view returns (uint256)',
  'function payoutNumerators(bytes32, uint256) view returns (uint256)',
  'function payoutDenominator(bytes32) view returns (uint256)',
  'function getCollectionId(bytes32, bytes32, uint256) view returns (bytes32)',
  'function getPositionId(address, bytes32) view returns (uint256)',
]);

// Verify both tokens against finalized CTF state before deciding a loss.
// Also verify the winning token immediately before signing a sweep.
// CTF negative-risk positions use the Neg Risk Adapter's wrapped collateral.
export async function verifyCtfPayout(
  client: Pick<PublicClient<Transport, typeof polygon>, 'getChainId' | 'readContract'>,
  conditionId: string,
  tokenId: string,
  negRisk: boolean,
  otherTokenId?: string,
  split = false
) {
  assertCtfCondition(conditionId);
  const ctf = { address: contracts.ctf, abi: conditionAbi, blockTag: 'finalized' } as const;
  const [chain, slots, denominator, first, second, collateral] = await Promise.all([
    client.getChainId(),
    client.readContract({ ...ctf, functionName: 'getOutcomeSlotCount', args: [conditionId] }),
    client.readContract({ ...ctf, functionName: 'payoutDenominator', args: [conditionId] }),
    client.readContract({ ...ctf, functionName: 'payoutNumerators', args: [conditionId, 0n] }),
    client.readContract({ ...ctf, functionName: 'payoutNumerators', args: [conditionId, 1n] }),
    negRisk
      ? client.readContract({
          address: contracts.negRiskAdapter,
          abi: parseAbi(['function wcol() view returns (address)']),
          functionName: 'wcol',
          blockTag: 'finalized',
        })
      : contracts.usdcE,
  ]);
  if (
    chain !== polygon.id ||
    slots !== 2n ||
    denominator === 0n ||
    first + second !== denominator ||
    (split ? first !== second : first !== 0n && second !== 0n)
  )
    throw new Error(split ? 'No confirmed equal CTF split' : 'No unique Polygon CTF winner');
  const positionId = async (index: bigint) => {
    const collection = await client.readContract({
      ...ctf,
      functionName: 'getCollectionId',
      args: [zeroHash, conditionId, index],
    });
    return client.readContract({
      ...ctf,
      functionName: 'getPositionId',
      args: [collateral, collection],
    });
  };
  const [primary, other] = await Promise.all([
    positionId(first ? 1n : 2n),
    otherTokenId === undefined ? undefined : positionId(first ? 2n : 1n),
  ]);
  if (split) {
    // Neither token is a loser. Bind both CLOB IDs to the same on-chain pair.
    const ids = new Set([primary.toString(), other?.toString()]);
    if (!otherTokenId || otherTokenId === tokenId || !ids.has(tokenId) || !ids.has(otherTokenId))
      throw new Error('Split tokens do not match the CTF condition');
  } else if (primary.toString() !== tokenId || other?.toString() !== otherTokenId)
    throw new Error('CTF winner or loser does not match the requested position');
}

const redemptionAbi = parseAbi([
  'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)',
]);

// Both adapters wrap the underlying USDC.e into pUSD, including for legacy CTF shares.
// https://docs.polymarket.com/trading/positions/manage
export function ctfRedemption(conditionId: string, negRisk: boolean) {
  assertCtfCondition(conditionId);
  return {
    to: negRisk ? contracts.negRiskCollateralAdapter : contracts.collateralAdapter,
    value: '0',
    data: encodeFunctionData({
      abi: redemptionAbi,
      functionName: 'redeemPositions',
      args: [contracts.pUsd, zeroHash, conditionId, [1n, 2n]],
    }),
  };
}

export type RedemptionTarget =
  | { protocol: 'v1'; negRisk: boolean }
  | { protocol: 'v2'; tokenId: string; amount: bigint };

export function redemptionTarget(
  market: { protocol: 'v1' | 'v2'; negRisk: boolean },
  conditionId: string,
  tokenId: string,
  filledShares: string | null
): RedemptionTarget {
  const matchesV2 = v2OutcomeIndex(conditionId, tokenId) !== null;
  if (matchesV2 !== (market.protocol === 'v2')) {
    throw new Error('Redemption protocol and position disagree');
  }
  if (market.protocol !== 'v2') return { protocol: 'v1', negRisk: market.negRisk };
  if (!filledShares || !/^[1-9]\d*$/.test(filledShares)) {
    throw new Error('V2 redemption requires confirmed shares');
  }
  return { protocol: 'v2', tokenId, amount: BigInt(filledShares) };
}

// https://docs.polymarket.com/migrate/polymarket-v2/contract-integrations
const payoutAbi = parseAbi(['function getPayout(uint256, uint256) view returns (uint256)']);
const routerAbi = parseAbi(['function redeem(bytes31, uint256, uint256)']);

export function positionModule(token: bigint) {
  switch (token >> 248n) {
    case 1n:
      return contracts.binaryModule;
    case 2n:
      return contracts.negRiskModule;
    default:
      throw new Error('Unsupported V2 position module');
  }
}

// Require both sides of a final binary resolution. A zero payout is evidence
// of a loss only when the other outcome pays in full. A revert is unresolved.
export async function verifyV2Payout(
  client: Pick<PublicClient<Transport, typeof polygon>, 'getChainId' | 'readContract'>,
  conditionId: string,
  token: string,
  opposite: string,
  amount = 1_000_000n,
  split = false
) {
  const index = v2OutcomeIndex(conditionId, token);
  if (index === null || v2OutcomeIndex(conditionId, opposite) !== 1 - index || amount <= 0n)
    throw new Error('Invalid V2 winning or losing position');
  positionModule(BigInt(token));
  const payout = (id: string) =>
    client.readContract({
      address: contracts.positionManager,
      abi: payoutAbi,
      functionName: 'getPayout',
      args: [BigInt(id), amount],
      blockTag: 'finalized',
    });
  const [chain, first, second] = await Promise.all([
    client.getChainId(),
    payout(token),
    payout(opposite),
  ]);
  const expected = payoutForShares(amount, split);
  if (chain !== polygon.id || first !== expected || second !== (split ? expected : 0n))
    throw new Error(
      split ? 'No matching Polygon V2 split' : 'No matching unique Polygon V2 winner'
    );
}

export function redemptionCall(conditionId: string, target: RedemptionTarget) {
  if (target.protocol === 'v1') return ctfRedemption(conditionId, target.negRisk);
  const index = v2OutcomeIndex(conditionId, target.tokenId);
  if (index === null || target.amount <= 0n) throw new Error('Invalid V2 redemption');
  positionModule(BigInt(target.tokenId));
  // v2OutcomeIndex validates the zero padding before we narrow bytes32 to bytes31.
  return {
    to: contracts.router,
    value: '0',
    data: encodeFunctionData({
      abi: routerAbi,
      functionName: 'redeem',
      args: [conditionId.slice(0, -2) as Hex, BigInt(index), target.amount],
    }),
  };
}

export function redeemedPusd(
  receipt: Pick<TransactionReceipt, 'status' | 'logs'>,
  safe: Address,
  positionBalance: bigint,
  protocol: 'v1' | 'v2' = 'v1'
): bigint {
  if (receipt.status !== 'success') throw new Error('Position redemption reverted');
  // A Safe transaction can report success while the inner call failed. Count
  // only pUSD paid to this Safe in this transaction, never concurrent deposits.
  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, contracts.pUsd)),
  });
  let amount = 0n;
  for (const { args } of transfers) {
    if (isAddressEqual(args.from, safe) && args.value > 0n)
      throw new Error('Unexpected pUSD debit during redemption');
    if (isAddressEqual(args.to, safe)) {
      if (protocol === 'v2' && !isAddressEqual(args.from, zeroAddress))
        throw new Error('Expected V2 redemption to mint pUSD to the Safe');
      amount += args.value;
    }
  }
  if (amount <= 0n || amount !== positionBalance) {
    throw new Error('Unexpected pUSD redemption amount, review receipt before retrying');
  }
  return amount;
}
