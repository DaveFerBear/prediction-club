import { Prisma } from '@prediction-club/db';

// Group before joining to clubs so neither members nor picks multiply the volume.
// Amounts are signed integer strings. Keep full precision through the sum.
export function allTimeCommitVolumeSql(clubIds: Prisma.Sql) {
  return Prisma.sql`
    SELECT e."clubId", SUM(CASE
      WHEN e.type = 'COMMIT' THEN abs(e.amount::numeric)
      ELSE -e.amount::numeric
    END)::text AS volume
    FROM "LedgerEntry" e
    LEFT JOIN "PredictionRound" p ON p.id = e."predictionRoundId"
    WHERE e."clubId" IN (${clubIds})
      AND p.status IS DISTINCT FROM 'CANCELLED'
      AND (e.type = 'COMMIT' OR (
        e.type = 'ADJUSTMENT' AND e.metadata->>'source' IN (
          'order-unused-budget', 'prediction-round-cancelled-reversal'
        )
      ))
    GROUP BY e."clubId"
  `;
}
