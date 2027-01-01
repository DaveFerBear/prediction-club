import type { PredictionRound } from '@prediction-club/db';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import { encodeFunctionData, erc1155Abi, type Address } from 'viem';
import { z } from 'zod';
import { participatingMemberWhere } from './round-status';
import {
  createPolymarketPublicClient,
  POLYMARKET_CHAIN_ID,
  POLYMARKET_CLOB_URL,
} from './polymarket';

type Winner = Pick<PredictionRound, 'conditionId' | 'targetTokenId' | 'targetOutcome' | 'outcome'>;
const operators = {
  standard: contracts.collateralAdapter,
  'negative-risk': contracts.negRiskCollateralAdapter,
} as const;
export type RedemptionAdapter = keyof typeof operators;

const conditionId = z.string().regex(/^0x[0-9a-f]{64}$/i);
const token = z.object({
  token_id: z.string().regex(/^\d+$/),
  outcome: z.string().trim().min(1),
  winner: z.boolean(),
});
const closedMarket = z.object({
  version: z.literal('v1'),
  neg_risk: z.boolean(),
  condition_id: conditionId,
  closed: z.literal(true),
  accepting_orders: z.literal(false),
  tokens: z.tuple([token, token]),
  is_50_50_outcome: z.boolean().nullish(),
  error: z.never().nullish(),
  status: z.string().nullish(),
  resolutionStatus: z.string().nullish(),
  resolution_status: z.string().nullish(),
  umaResolutionStatus: z.string().nullish(),
  uma_resolution_status: z.string().nullish(),
});

export function adapterForWinner(round: Winner, response: unknown): RedemptionAdapter | null {
  const market = closedMarket.safeParse(response);
  if (!market.success) return null;
  const {
    condition_id,
    tokens,
    status,
    resolutionStatus,
    resolution_status,
    umaResolutionStatus,
    uma_resolution_status,
  } = market.data;
  if (
    [status, resolutionStatus, resolution_status, umaResolutionStatus, uma_resolution_status].some(
      (s) => /propos|disput/i.test(s ?? '')
    )
  )
    return null;
  const label = round.targetOutcome.trim().toLowerCase();
  const picked = tokens.find(
    (t) => t.token_id === round.targetTokenId && t.outcome.toLowerCase() === label
  );
  if (
    !picked ||
    condition_id.toLowerCase() !== round.conditionId.toLowerCase() ||
    tokens[0].token_id === tokens[1].token_id ||
    tokens[0].outcome.toLowerCase() === tokens[1].outcome.toLowerCase() ||
    tokens.some((t) => t.outcome === '50/50')
  )
    return null;
  // The worker reserves 50/50 for an equal payout on both tokens. Neither
  // a missing winner nor a split flag alone authorizes a wallet approval.
  if (round.outcome === '50/50') {
    if (market.data.is_50_50_outcome !== true || tokens.some((t) => t.winner)) return null;
  } else if (
    market.data.is_50_50_outcome ||
    !picked.winner ||
    tokens.every((t) => t.winner) ||
    label !== round.outcome?.trim().toLowerCase()
  ) {
    return null;
  }
  return market.data.neg_risk ? 'negative-risk' : 'standard';
}

// Both the wallet summary and the POST use live state. The client supplies no
// operator address, transaction data or user identity.
export async function pendingRedemption(input: {
  userId: string;
  clubId: string;
  safe: Address;
  roundId?: string;
  missingOperators?: readonly Address[];
}) {
  if (POLYMARKET_CHAIN_ID !== 137) return null;
  const { prisma, Prisma } = await import('@prediction-club/db');
  const rounds = await prisma.predictionRound.findMany({
    where: {
      id: input.roundId,
      clubId: input.clubId,
      status: 'RESOLVED',
      settledAt: null,
      members: {
        some: {
          ...participatingMemberWhere,
          userId: input.userId,
          settledAt: null,
          redemptionAttempt: { equals: Prisma.DbNull },
          redemptionTxHash: null,
          redeemedAt: null,
          redeemedAmount: '0',
        },
      },
    },
    select: {
      id: true,
      marketTitle: true,
      marketSlug: true,
      conditionId: true,
      targetTokenId: true,
      targetOutcome: true,
      outcome: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  const client = createPolymarketPublicClient();
  for (const round of rounds) {
    if (!conditionId.safeParse(round.conditionId).success || !round.outcome) continue;
    const response = await fetch(`${POLYMARKET_CLOB_URL}/markets/${round.conditionId}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error('CLOB verification unavailable');
    const adapter = adapterForWinner(round, await response.json());
    if (!adapter) continue;
    // A wallet can have wins of both kinds. Skip already approved operators
    // in the summary so the oldest win cannot hide a later missing approval.
    if (input.missingOperators && !input.missingOperators.includes(operators[adapter])) continue;
    const balance = await client.readContract({
      address: contracts.ctf,
      abi: erc1155Abi,
      functionName: 'balanceOf',
      args: [input.safe, BigInt(round.targetTokenId)],
    });
    // CTF rounds down per token in base units.
    const payout = round.outcome === '50/50' ? balance / 2n : balance;
    if (payout > 0n)
      return { roundId: round.id, title: round.marketTitle || round.marketSlug, adapter };
  }
  return null;
}

export function isRedemptionApproved(safe: Address, adapter: RedemptionAdapter) {
  return createPolymarketPublicClient().readContract({
    address: contracts.ctf,
    abi: erc1155Abi,
    functionName: 'isApprovedForAll',
    args: [safe, operators[adapter]],
  });
}

export function redemptionApprovalTransaction(adapter: RedemptionAdapter) {
  return {
    to: contracts.ctf,
    value: '0',
    data: encodeFunctionData({
      abi: erc1155Abi,
      functionName: 'setApprovalForAll',
      args: [operators[adapter], true],
    }),
  };
}
