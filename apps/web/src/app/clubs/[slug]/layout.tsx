import type { Metadata } from 'next';
import { prisma } from '@prediction-club/db';
import { visibleClubWhere } from '@/controllers/ClubController';
import { loadClubPerformance } from '@/lib/club-performance';

export const dynamic = 'force-dynamic';

async function getClubReturn(clubId: string): Promise<string | null> {
  try {
    const perf = (await loadClubPerformance([clubId])).get(clubId);
    if (!perf?.hasWindowActivity) return null;
    const pct = perf.simpleReturn * 100;
    return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
  } catch {
    return null;
  }
}

export async function generateMetadata({
  params,
}: {
  params: { slug: string };
}): Promise<Metadata> {
  try {
    const club = await prisma.club.findUnique({
      where: visibleClubWhere(params.slug, null),
      select: {
        id: true,
        name: true,
        description: true,
      },
    });

    if (!club) {
      return {
        title: 'Club | Prediction Club',
        description: 'Trade predictions together on Polymarket.',
      };
    }

    const title = `${club.name} | Prediction Club`;
    const returnPct = await getClubReturn(club.id);

    const parts: string[] = [];
    if (returnPct) parts.push(`30d return: ${returnPct}`);
    const clubDesc = club.description?.trim();
    if (clubDesc) {
      parts.push(clubDesc);
    } else {
      parts.push('Trade predictions together on Polymarket.');
    }
    const description = parts.join(' · ');

    return {
      title,
      description,
      openGraph: {
        title,
        description,
      },
      twitter: {
        card: 'summary_large_image',
        title,
        description,
      },
    };
  } catch {
    return {
      title: 'Club | Prediction Club',
      description: 'Trade predictions together on Polymarket.',
    };
  }
}

export default function ClubLayout({ children }: { children: React.ReactNode }) {
  return children;
}
