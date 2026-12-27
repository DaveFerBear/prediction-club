import { prisma } from '@prediction-club/db';
import {
  type ClubPerformance,
  computeClubPerformanceFromRounds,
  PICK_WINDOW_DAYS,
  type OpenRoundMemberLike,
  type RoundMemberLike,
} from './performance';
import { fetchMidpointPrices } from './polymarket-prices';
import { effectiveRoundStatus, participatingMemberWhere } from './round-status';

// Load each position once. Separate reads for open and settled positions can
// double-count (or miss) a trade when the worker settles between the reads.
export async function loadClubPerformance(clubIds: string[], now = new Date()) {
  const result = new Map<string, ClubPerformance>();
  if (!clubIds.length) return result;

  const days = PICK_WINDOW_DAYS;
  const members = await prisma.predictionRoundMember.findMany({
    where: {
      ...participatingMemberWhere,
      predictionRound: {
        clubId: { in: clubIds },
        status: { not: 'CANCELLED' },
        createdAt: { gte: new Date(now.getTime() - days * 86_400_000) },
      },
    },
    select: {
      commitAmount: true,
      payoutAmount: true,
      pnlAmount: true,
      orderPrice: true,
      predictionRound: {
        select: {
          clubId: true,
          createdAt: true,
          status: true,
          settledAt: true,
          targetTokenId: true,
          outcome: true,
          targetOutcome: true,
        },
      },
    },
  });

  const byClub = new Map<string, { settled: RoundMemberLike[]; open: OpenRoundMemberLike[] }>();
  const tokenIds: string[] = [];
  for (const member of members) {
    const round = member.predictionRound;
    const group = byClub.get(round.clubId) ?? { settled: [], open: [] };
    const status = effectiveRoundStatus(round);
    if (status === 'SETTLED') {
      group.settled.push(member);
    } else if (status === 'COMMITTED' || status === 'RESOLVED') {
      group.open.push(member);
      if (status === 'COMMITTED') tokenIds.push(round.targetTokenId);
    }
    byClub.set(round.clubId, group);
  }

  const prices = await fetchMidpointPrices(tokenIds);
  for (const id of clubIds) {
    const group = byClub.get(id);
    const performance = computeClubPerformanceFromRounds(group?.settled ?? [], days, now, {
      members: group?.open ?? [],
      prices,
    });
    result.set(id, performance);
  }
  return result;
}
