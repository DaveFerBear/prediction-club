import { Prisma, prisma } from '@prediction-club/db';
import type { DirectoryPerformance } from './club-directory';
import { computePickReturns, hasFilledOrder, type OpenRoundMemberLike } from './performance';
import { fetchMidpointPrices } from './polymarket-prices';
import { positionSelect, pUsdCommitCount } from './position-select';
import { participatingMemberWhere } from './round-status';

type SettledTotals = {
  clubId: string;
  predictionCount: number;
  cost: string;
  payouts: string;
};

export async function loadDirectoryPerformance(
  clubIds: string[],
  days: number | null,
  now = new Date()
) {
  const results = new Map<string, DirectoryPerformance>();
  if (!clubIds.length) return results;
  const start = days == null ? undefined : new Date(now.getTime() - days * 86_400_000);

  // Aggregate closed history in the database. Both reads must see the same
  // snapshot so a pick settling between them is counted exactly once.
  const [settled, open] = await prisma.$transaction(
    [
      prisma.$queryRaw<SettledTotals[]>`
        SELECT r."clubId", COUNT(DISTINCT r.id)::int AS "predictionCount",
          SUM(m."commitAmount"::numeric)::text AS cost,
          SUM(m."payoutAmount"::numeric)::text AS payouts
        FROM "PredictionRound" r
        JOIN "PredictionRoundMember" m ON m."predictionRoundId" = r.id
        WHERE r."clubId" = ANY(${clubIds}::text[])
          AND r.status <> 'CANCELLED' AND (r.status = 'SETTLED' OR r."settledAt" IS NOT NULL)
          AND m."orderStatus" IS DISTINCT FROM 'RELEASED' AND m."commitAmount"::numeric > 0
          AND r."createdAt" <= ${now}
          ${start ? Prisma.sql`AND r."createdAt" >= ${start}` : Prisma.empty}
        GROUP BY r."clubId"
      `,
      prisma.predictionRound.findMany({
        where: {
          clubId: { in: clubIds },
          status: { in: ['PENDING', 'COMMITTED', 'RESOLVED'] },
          settledAt: null,
          createdAt: { gte: start, lte: now },
        },
        select: {
          clubId: true,
          createdAt: true,
          status: true,
          targetTokenId: true,
          outcome: true,
          targetOutcome: true,
          _count: pUsdCommitCount,
          members: {
            where: { ...participatingMemberWhere, commitAmount: { not: '0' } },
            select: positionSelect,
          },
        },
      }),
    ],
    { isolationLevel: 'RepeatableRead' }
  );

  const byClub = new Map<
    string,
    {
      count: number;
      cost: bigint;
      payouts: bigint;
      positions: OpenRoundMemberLike[];
    }
  >();
  for (const row of settled) {
    byClub.set(row.clubId, {
      count: row.predictionCount,
      cost: BigInt(row.cost),
      payouts: BigInt(row.payouts),
      positions: [],
    });
  }
  const tokens: string[] = [];
  for (const { members, ...round } of open) {
    // A round can remain pending while another member's order is being checked.
    const invested =
      round.status === 'PENDING'
        ? members.filter((m) => m.settledAt || hasFilledOrder(m))
        : members;
    if (!invested.length) continue;
    const group = byClub.get(round.clubId) ?? { count: 0, cost: 0n, payouts: 0n, positions: [] };
    group.count++;
    for (const member of invested) {
      if (member.settledAt) {
        group.cost += BigInt(member.commitAmount);
        group.payouts += BigInt(member.payoutAmount);
      } else {
        group.positions.push({ ...member, predictionRound: round });
        if (round.status !== 'RESOLVED') tokens.push(round.targetTokenId);
      }
    }
    byClub.set(round.clubId, group);
  }

  const prices = await fetchMidpointPrices(tokens, 'batch');
  for (const id of clubIds) {
    const group = byClub.get(id);
    if (!group) {
      results.set(id, { days, predictionCount: 0, hasWindowActivity: false, simpleReturn: null });
      continue;
    }
    const { simpleReturn, hasWindowActivity } = computePickReturns(
      group.cost,
      group.payouts,
      group.positions,
      prices
    );
    // A missing price must never turn a partial return into a ranked score.
    results.set(id, {
      days,
      predictionCount: group.count,
      hasWindowActivity,
      simpleReturn,
    });
  }
  return results;
}
