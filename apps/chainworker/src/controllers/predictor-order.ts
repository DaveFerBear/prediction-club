import type { Prisma } from '@prediction-club/db';
import { scheduledBudget, utcDayStart } from '@prediction-club/shared';
import {
  MAX_SOURCE_AGE_MS,
  marketSnapshot,
  predictionId,
  predictionSchema,
  rulesDigest,
  type PredictionSubmission,
} from '@prediction-club/shared/predictions';
import type { PendingRound, RoundMember } from '../types/chainworker-db';
import { matchesPredictorAuthor, predictorPolicy } from './predictor-policy';

type Request = {
  payload: unknown;
  createdAt: Date;
  processedAt: Date;
  expiresAt: Date;
  transfer: string | null;
  now: Date;
};

// poll.ts passes the same round instance into the pre-sign check and the
// locked claim. Only reuse a market check for that exact, unchanged attempt.
// Never wait on Gamma inside the claim transaction.
const checked = new WeakMap<PendingRound, string>();

async function checkMarket(round: PendingRound, submission: PredictionSubmission, now: Date) {
  const response = await fetch('https://gamma-api.polymarket.com/markets/' + submission.marketId, {
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Predictor market verification unavailable');
  const raw = await response.json();
  const market = marketSnapshot(raw, submission.source.postedAt, now.getTime());
  if (
    !market ||
    market.id !== submission.marketId ||
    market.conditionId !== round.conditionId.toLowerCase() ||
    Date.parse(market.end) !== round.marketEndAt?.getTime() ||
    rulesDigest(market) !== submission.rulesDigest
  )
    throw new Error('Predictor market no longer matches request');
  const tokens: unknown =
    typeof raw.clobTokenIds === 'string' ? JSON.parse(raw.clobTokenIds) : raw.clobTokenIds;
  const index = market.outcomes.indexOf(submission.outcome);
  if (index < 0 || !Array.isArray(tokens) || tokens[index] !== round.targetTokenId)
    throw new Error('Predictor outcome token mismatch');
}

// False means the source has expired. Other failures block signing and
// submission but leave the reservation intact for investigation.
export async function checkPredictorOrder(
  tx: Prisma.TransactionClient,
  round: PendingRound,
  member: RoundMember,
  slug: string
): Promise<boolean> {
  const prior = checked.get(round);
  checked.delete(round);
  const policy = predictorPolicy();
  const club = policy.clubs.find((c) => c.clubId === round.clubId);
  const enabled = Math.max(
    Date.parse(policy.enabledAt),
    Date.parse(club?.enabledAt ?? policy.enabledAt)
  );
  const wallet = member.clubWallet;
  if (
    !club ||
    !Number.isFinite(enabled) ||
    club.slug !== slug ||
    club.agentUserId !== member.userId ||
    !wallet ||
    club.walletId !== wallet.id ||
    club.safe.toLowerCase() !== wallet.polymarketSafeAddress?.toLowerCase() ||
    club.owner.toLowerCase() !== wallet.turnkeyWalletAddress.toLowerCase() ||
    !round.marketEndAt ||
    !member.user.turnkeySubOrgId
  )
    throw new Error('Predictor order outside approved scope');

  // The existing worker's generated client predates the treasury models.
  // A processed request may have skipped funding, but a recorded transfer
  // must be confirmed for this exact wallet before the order can proceed.
  const [request] = await tx.$queryRaw<Request[]>`
    SELECT q.payload, q."createdAt", q."processedAt", q."expiresAt",
           t."txHash" AS transfer, clock_timestamp() AS now
    FROM "PredictionFundingRequest" q
    JOIN "Club" c ON c.id = q."clubId" AND c.slug = ${slug}
      AND c."createdByUserId" = ${club.creatorId} AND c."isPublic"
    JOIN "XAccount" x ON x."clubId" = c.id AND x."authorId" = q.payload #>> '{source,authorId}'
      AND lower(x.handle) = lower(q.payload #>> '{source,handle}') AND x.status IN ('ACTIVE', 'DORMANT')
    JOIN "ClubWallet" w ON w."clubId" = c.id AND w.id = ${club.walletId}
      AND w."userId" = ${club.agentUserId} AND NOT w."isDisabled"
      AND w."provisioningStatus" = 'READY' AND w."pendingFunding" IS NULL
      AND lower(w."polymarketSafeAddress") = lower(${club.safe})
      AND lower(w."turnkeyWalletAddress") = lower(${club.owner})
      AND w."turnkeyWalletAccountId" = ${wallet.turnkeyWalletAccountId}
      AND w."polymarketApiKeyId" IS NOT NULL AND w."polymarketApiSecret" IS NOT NULL
      AND w."polymarketApiPassphrase" IS NOT NULL
    JOIN "User" u ON u.id = w."userId" AND u."turnkeySubOrgId" = ${member.user.turnkeySubOrgId}
      AND u."turnkeyEndUserId" IS NOT NULL
    JOIN "PredictionRound" r ON r.id = q.id AND r."clubId" = c.id
      AND r."conditionId" = ${round.conditionId} AND r."marketId" = ${round.marketId}
      AND r."targetOutcome" = ${round.targetOutcome} AND r."targetTokenId" = ${round.targetTokenId}
      AND r."marketEndAt" = ${round.marketEndAt} AND r."settledAt" IS NULL
    JOIN "PredictionRoundMember" m ON m."predictionRoundId" = r.id AND m.id = ${member.id}
      AND m."userId" = w."userId" AND m."commitAmount" = ${scheduledBudget}
      AND m."settledAt" IS NULL AND m."orderId" IS NULL AND m."orderStatus" IS NULL
      AND m."orderDigest" IS NULL AND m."filledShares" IS NULL
    LEFT JOIN "TreasuryTransfer" t ON t."predictionId" = q.id
    WHERE q.id = ${round.id} AND q."clubId" = ${round.clubId}
      AND q."processedAt" BETWEEN q."createdAt" AND r."createdAt"
      AND (t."txHash" IS NULL OR (
        t."clubId" = c.id AND t."agentUserId" = w."userId" AND t."walletId" = w.id
        AND lower(t.safe) = lower(w."polymarketSafeAddress")
        AND t.amount BETWEEN 1 AND ${BigInt(scheduledBudget)} AND t."approvedAt" <= q."createdAt"
        AND t."reservedAt" BETWEEN q."createdAt" AND q."processedAt"
        AND t."confirmedAt" BETWEEN t."reservedAt" AND r."createdAt"
      ))
      AND NOT EXISTS (
        SELECT 1 FROM "PredictionRound" other
        WHERE other."clubId" = c.id AND other."createdByUserId" = w."userId"
          AND other.id <> r.id AND other."createdAt" >= ${utcDayStart(round.createdAt)}
      )`;
  if (!request) throw new Error('Unverified Predictor reservation or funding');
  const payload = predictionSchema.safeParse(request.payload);
  if (!payload.success) throw new Error('Invalid Predictor request');
  const data = payload.data;
  const { source } = data;
  const posted = Date.parse(source.postedAt);
  const created = request.createdAt.getTime();
  const expires = request.expiresAt.getTime();
  if (
    predictionId(data) !== round.id ||
    data.clubSlug !== slug ||
    data.marketId !== round.marketId ||
    data.outcome !== round.targetOutcome ||
    !matchesPredictorAuthor(club, source) ||
    posted !== Number(BigInt(source.postId) >> 22n) + 1288834974657 ||
    posted < enabled ||
    created < enabled ||
    posted > created + 60_000 ||
    expires <= created ||
    expires > posted + MAX_SOURCE_AGE_MS ||
    expires > round.marketEndAt.getTime()
  )
    throw new Error('Predictor source or target mismatch');
  if (expires <= request.now.getTime() || round.createdAt < utcDayStart(request.now)) return false;

  const fingerprint = JSON.stringify([
    club,
    policy.enabledAt,
    data,
    request.createdAt,
    request.processedAt,
    request.expiresAt,
    request.transfer,
    round.conditionId,
    round.targetTokenId,
    round.marketEndAt,
    round.createdAt,
    member.id,
  ]);
  if ('$transaction' in tx && typeof tx.$transaction === 'function') {
    await checkMarket(round, data, request.now);
    checked.set(round, fingerprint);
  } else if (prior !== fingerprint) {
    throw new Error('Predictor scope changed after market verification');
  }
  return true;
}
