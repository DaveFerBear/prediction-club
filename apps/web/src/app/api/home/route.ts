import { prisma, Prisma, type PredictionRound } from '@prediction-club/db';
import { LedgerController } from '@/controllers';
import type { HomeClubItem, HomeDataPayload, HomePick } from '@/hooks/use-home-data';
import { apiResponse, serverError } from '@/lib/api';
import { aiModelForClub } from '@/lib/ai-managers';
import { loadClubPerformance } from '@/lib/club-performance';
import { effectiveRoundStatus } from '@/lib/round-status';

export const dynamic = 'force-dynamic';

type HomeClub = Omit<HomeClubItem, 'latestPick'>;
type PickRow = Pick<PredictionRound, 'clubId' | 'settledAt' | keyof HomePick>;

async function latestPublicPicks(clubIds: string[]) {
  const picks = new Map<string, HomePick>();
  if (!clubIds.length) return picks;

  // Select one row per featured club in Postgres so old commentary never
  // needs to be loaded into the web process. Recheck visibility on this read.
  const rows = await prisma.$queryRaw<PickRow[]>`
    SELECT DISTINCT ON (p."clubId") p."clubId", p.id, p."marketTitle", p."marketEndAt",
      p."targetOutcome", p.outcome, p.status, p."createdAt", p."resolvedAt", p."settledAt", p.commentary
    FROM "PredictionRound" p
    JOIN "Club" c ON c.id = p."clubId"
    WHERE c."isPublic" AND c.id IN (${Prisma.join(clubIds)})
    ORDER BY p."clubId", p."createdAt" DESC, p.id DESC
  `;
  for (const { clubId, settledAt, ...pick } of rows) {
    picks.set(clubId, {
      ...pick,
      status: effectiveRoundStatus({ status: pick.status, settledAt }),
      createdAt: pick.createdAt.toISOString(),
      marketEndAt: pick.marketEndAt?.toISOString() ?? null,
      resolvedAt: pick.resolvedAt?.toISOString() ?? null,
    });
  }
  return picks;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return sorted[mid];
}

function compareClubs(a: HomeClub, b: HomeClub): number {
  const volumeA = BigInt(a.allTimeCommittedVolume);
  const volumeB = BigInt(b.allTimeCommittedVolume);
  if (volumeA !== volumeB) {
    return volumeA > volumeB ? -1 : 1;
  }

  const returnA = a.performance?.hasWindowActivity ? a.performance.simpleReturn : -Infinity;
  const returnB = b.performance?.hasWindowActivity ? b.performance.simpleReturn : -Infinity;
  if (returnA !== returnB) {
    return returnB - returnA;
  }

  return a.name.localeCompare(b.name);
}

/**
 * GET /api/home
 * Aggregate public club metrics for the landing page.
 */
export async function GET() {
  try {
    const clubs = await prisma.club.findMany({
      where: { isPublic: true },
      orderBy: { createdAt: 'desc' },
      include: {
        _count: {
          select: {
            members: { where: { status: 'ACTIVE' } },
            predictionRounds: true,
          },
        },
      },
    });

    const clubIds = clubs.map((club) => club.id);
    const [volumeByClub, perfByClub] = await Promise.all([
      LedgerController.getClubsAllTimeCommitVolume({ clubIds }),
      loadClubPerformance(clubIds),
    ]);

    const enrichedClubs: HomeClub[] = clubs.map((club) => ({
      id: club.id,
      name: club.name,
      slug: club.slug,
      aiModel: aiModelForClub(club.slug),
      description: club.description,
      isPublic: club.isPublic,
      createdByUserId: club.createdByUserId,
      allTimeCommittedVolume: volumeByClub.get(club.id) ?? '0',
      performance: perfByClub.get(club.id) ?? null,
      _count: {
        members: club._count.members,
        predictionRounds: club._count.predictionRounds,
      },
    }));

    const totalAllTimeVolume = enrichedClubs.reduce(
      (sum, club) => sum + BigInt(club.allTimeCommittedVolume),
      0n
    );

    const returns = enrichedClubs.flatMap(({ performance }) =>
      performance?.hasWindowActivity ? [performance.simpleReturn] : []
    );

    const featuredClubs = [...enrichedClubs].sort(compareClubs).slice(0, 24);
    const picks = await latestPublicPicks(featuredClubs.map((club) => club.id));
    const now = new Date();
    const payload: HomeDataPayload = {
      kpis: {
        totalAllTimeVolume: totalAllTimeVolume.toString(),
        medianSimpleReturn30d: median(returns),
        publicClubCount: enrichedClubs.length,
      },
      clubs: featuredClubs.map((club) => ({ ...club, latestPick: picks.get(club.id) ?? null })),
      generatedAt: now.toISOString(),
    };

    return apiResponse(payload);
  } catch (error) {
    console.error('Error building home payload:', error);
    return serverError();
  }
}
