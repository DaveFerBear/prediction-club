import { Prisma } from '@prediction-club/db';

// The chain balance already reflects finalized debits, even if another member
// is waiting. Older workers could also move a match to COMMITTED too early.
// Join by member so one wallet's confirmation never releases another's hold.
export async function buyReservations(
  tx: Prisma.TransactionClient,
  clubId: string,
  userIds: string[]
) {
  if (!userIds.length) return [];
  return tx.$queryRaw<{ userId: string; amount: string }[]>`
    SELECT e."userId", e.amount
    FROM "LedgerEntry" e
    JOIN "PredictionRound" r ON r.id = e."predictionRoundId"
    LEFT JOIN "PredictionRoundMember" m
      ON m."predictionRoundId" = r.id AND m."userId" = e."userId"
    WHERE e."clubId" = ${clubId} AND e."userId" IN (${Prisma.join(userIds)})
      AND e.asset = 'pUSD' AND e.type = 'COMMIT'
      AND r."settledAt" IS NULL AND m."settledAt" IS NULL
      AND m."filledShares" IS NULL
      AND (r.status = 'PENDING' OR (r.status IN ('COMMITTED','RESOLVED') AND m."orderId" IS NOT NULL))
  `;
}
