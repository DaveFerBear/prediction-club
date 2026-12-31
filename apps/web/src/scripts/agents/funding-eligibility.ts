import type { PredictionFundingRequest, Prisma } from '@prediction-club/db';
import {
  marketSnapshot,
  MAX_SOURCE_AGE_MS,
  predictionId,
  predictionSchema,
  rulesDigest,
} from '@prediction-club/shared/predictions';
import { isCtfMarket, matchesCtfOrder } from '@/controllers/GammaController';
import { scheduledBudget } from '@/lib/agent-orders';
import { assertBuyBudget } from '@/lib/order-fees';
import { activeRoundWhere } from '@/lib/round-status';
import { treasuryLimits } from './agent-funding-config';

// This is the only external market lookup outside assertBuyBudget. Bound the
// wait while the funding worker holds the same club lock as order creation.
async function readMarket(id: string): Promise<unknown> {
  const response = await fetch('https://gamma-api.polymarket.com/markets/' + id, {
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Funding market lookup failed');
  return response.json();
}

// Caller verifies treasury permission and holds the club lock. The web receipt
// can be hours old, so recheck the source, contract, side and book on every run.
export async function assertFundingEligibility(
  tx: Pick<Prisma.TransactionClient, 'xAccount' | 'predictionRound'>,
  request: Pick<PredictionFundingRequest, 'id' | 'clubId' | 'createdAt' | 'expiresAt' | 'payload'>
) {
  if (
    process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED !== 'true' ||
    scheduledBudget !== treasuryLimits.auto.toString()
  )
    throw new Error('Funding requires enabled orders and the approved buy budget');
  const parsed = predictionSchema.safeParse(request.payload);
  if (!parsed.success || request.id !== predictionId(parsed.data))
    throw new Error('Invalid funding prediction');
  const { marketId, outcome, source, clubSlug } = parsed.data;
  const posted = Date.parse(source.postedAt);
  const created = request.createdAt.getTime();
  const expires = request.expiresAt.getTime();
  const now = Date.now();
  // TeaPaw derives postedAt from the X ID. A rewritten date must never
  // extend the 24-hour window for an old post.
  if (
    posted !== Number(BigInt(source.postId) >> 22n) + 1288834974657 ||
    !(posted <= now + 60_000 && posted <= created + 60_000 && created <= now + 60_000) ||
    !(created < expires && now < expires && expires <= posted + MAX_SOURCE_AGE_MS)
  )
    throw new Error('Invalid funding prediction lifetime');

  const author = await tx.xAccount.findUnique({
    where: {
      authorId: source.authorId,
      status: { in: ['ACTIVE', 'DORMANT'] },
      clubId: request.clubId,
      club: { slug: clubSlug },
    },
    select: { handle: true },
  });
  if (!author || author.handle.toLowerCase() !== source.handle.toLowerCase())
    throw new Error('Funding source is no longer associated with this club');

  const raw = await readMarket(marketId);
  const market = marketSnapshot(raw, source.postedAt);
  if (
    !market ||
    !isCtfMarket(raw) ||
    market.id !== marketId ||
    rulesDigest(market) !== parsed.data.rulesDigest ||
    expires > Date.parse(market.end)
  )
    throw new Error('Funding market changed or closed');

  // marketSnapshot validates that these are two distinct token IDs, encoded
  // either as a JSON string or as an array, in the same order as the outcomes.
  const tokens: unknown =
    typeof raw.clobTokenIds === 'string' ? JSON.parse(raw.clobTokenIds) : raw.clobTokenIds;
  const targetTokenId: unknown = Array.isArray(tokens) && tokens[market.outcomes.indexOf(outcome)];
  if (typeof targetTokenId !== 'string') throw new Error('Invalid funding outcome');
  const order = { conditionId: market.conditionId, targetOutcome: outcome, targetTokenId };
  if (!matchesCtfOrder(raw, order)) throw new Error('Funding order does not match the market');
  const overlap = await tx.predictionRound.findFirst({
    where: {
      clubId: request.clubId,
      conditionId: { equals: market.conditionId, mode: 'insensitive' },
      ...activeRoundWhere,
    },
    select: { id: true },
  });
  if (overlap) throw new Error('This club already has an active prediction on this market');

  // CTF scheduled buys need a fillable 1 pUSD ask and supported fees within
  // the reserved 1.10 pUSD. Recheck expiry after all network calls complete.
  await assertBuyBudget({ ...order, commitAmount: scheduledBudget }, 'v1');
  if (Date.now() >= expires) throw new Error('Funding prediction expired while quoting');
  return {
    ...order,
    clubSlug,
    marketId,
    expiresAt: request.expiresAt,
    marketSlug: typeof raw.slug === 'string' ? raw.slug : null,
    marketTitle: market.question,
    marketEndAt: new Date(market.end),
  };
}
