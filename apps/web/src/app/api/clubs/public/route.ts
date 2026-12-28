import { NextRequest } from 'next/server';
import { ClubController, LedgerController } from '@/controllers';
import { loadClubPerformance } from '@/lib/club-performance';
import { apiResponse, serverError } from '@/lib/api';

/**
 * GET /api/clubs/public
 * List public clubs
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get('page') || '1');
    const pageSize = searchParams.get('pageSize');
    const result = await ClubController.listPublic({
      page,
      pageSize: pageSize ? parseInt(pageSize) : undefined,
      query: searchParams.get('q')?.trim().slice(0, 100),
    });
    const clubIds = result.items.map((club) => club.id);
    const [volumeByClub, perfByClub] = await Promise.all([
      LedgerController.getClubsActiveCommitVolume({ clubIds }),
      loadClubPerformance(clubIds),
    ]);

    const items = result.items.map((club) => ({
      ...club,
      activeCommittedVolume: volumeByClub.get(club.id) ?? '0',
      performance: perfByClub.get(club.id) ?? null,
    }));
    return apiResponse({ ...result, items });
  } catch (error) {
    console.error('Error listing public clubs:', error);
    return serverError();
  }
}
