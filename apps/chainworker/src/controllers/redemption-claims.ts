import type { Prisma } from '@prediction-club/db';
import type { PendingRound } from '../types/chainworker-db';

export async function requireCommittedSafe(
  tx: Prisma.TransactionClient,
  round: Pick<PendingRound, 'id' | 'clubId'>,
  userId: string,
  walletId: string,
  safe: string
) {
  const commits = await tx.ledgerEntry.findMany({
    where: { predictionRoundId: round.id, clubId: round.clubId, userId, type: 'COMMIT' },
    select: { safeAddress: true, clubWalletId: true },
  });
  if (
    commits.length !== 1 ||
    commits[0].safeAddress.toLowerCase() !== safe.toLowerCase() ||
    (commits[0].clubWalletId !== null && commits[0].clubWalletId !== walletId)
  )
    throw new Error('Redemption wallet does not match original commitment');
}

// CTF sweeps the Safe's full balance for a condition. Historical estimated
// payouts can still have unredeemed shares, even with a settlement timestamp.
// Match legacy commitments as well as the current wallet mapping.
export async function requireExclusivePosition(
  tx: Prisma.TransactionClient,
  round: Pick<PendingRound, 'id' | 'clubId' | 'conditionId' | 'targetTokenId'>,
  userId: string,
  safe: string
) {
  const conflict = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id
    FROM "PredictionRoundMember" m
    JOIN "PredictionRound" r ON r.id = m."predictionRoundId"
    WHERE (r.id <> ${round.id} OR m."userId" <> ${userId})
      AND LOWER(r."conditionId") = LOWER(${round.conditionId})
      AND r.status <> 'CANCELLED'
      AND m."orderStatus" IS DISTINCT FROM 'RELEASED'
      AND m."redemptionTxHash" IS NULL
      AND (
        (r.status IN ('PENDING', 'COMMITTED', 'RESOLVED') AND r."settledAt" IS NULL)
        OR r."targetTokenId" = ${round.targetTokenId}
      )
      AND (
        (r."clubId" = ${round.clubId} AND m."userId" = ${userId})
        OR EXISTS (
          SELECT 1 FROM "LedgerEntry" e
          WHERE e."predictionRoundId" = r.id AND e."userId" = m."userId"
            AND e.type = 'COMMIT' AND LOWER(e."safeAddress") = LOWER(${safe})
        )
      )
    LIMIT 1
  `;
  if (conflict.length)
    throw new Error('Multiple unverified claims share this Safe and condition, review required');
}
