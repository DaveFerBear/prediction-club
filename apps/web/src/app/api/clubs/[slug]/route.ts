import { NextRequest } from 'next/server';
import { z } from 'zod';
import { prisma } from '@prediction-club/db';
import { ClubController, ClubError, LedgerController } from '@/controllers';
import {
  apiResponse,
  apiError,
  validationError,
  notFoundError,
  forbiddenError,
  unauthorizedError,
  serverError,
} from '@/lib/api';
import { requireAuth, getCurrentUser, AuthError } from '@/lib/auth';
import { computeClubPerformanceFromRounds, type RoundMemberLike, type OpenRoundMemberLike } from '@/lib/performance';
import { fetchMidpointPrices } from '@/lib/polymarket-prices';

const updateClubSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  isPublic: z.boolean(),
});

/**
 * GET /api/clubs/[slug]
 * Get a club by slug
 */
export async function GET(request: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const viewer = await getCurrentUser(request);
    const club = await ClubController.getForViewer(params.slug, viewer?.id ?? null);
    const activeCommittedVolume = await LedgerController.getClubActiveCommitVolume({
      clubId: club.id,
    });

    const [roundMembers, openRoundMembers] = await Promise.all([
      prisma.predictionRoundMember.findMany({
        where: { predictionRound: { clubId: club.id, status: 'SETTLED' } },
        select: {
          commitAmount: true,
          payoutAmount: true,
          pnlAmount: true,
          predictionRound: { select: { clubId: true, createdAt: true, status: true } },
        },
      }),
      prisma.predictionRoundMember.findMany({
        where: {
          predictionRound: {
            clubId: club.id,
            status: { in: ['COMMITTED', 'RESOLVED'] },
          },
        },
        select: {
          commitAmount: true,
          orderPrice: true,
          predictionRound: {
            select: {
              clubId: true,
              createdAt: true,
              status: true,
              targetTokenId: true,
              outcome: true,
              targetOutcome: true,
            },
          },
        },
      }),
    ]);

    const tokenIds = [
      ...new Set(
        openRoundMembers
          .filter((m) => m.predictionRound.status === 'COMMITTED')
          .map((m) => m.predictionRound.targetTokenId)
      ),
    ];
    const prices = await fetchMidpointPrices(tokenIds);

    const performance = computeClubPerformanceFromRounds(
      roundMembers as unknown as RoundMemberLike[],
      30,
      undefined,
      {
        members: openRoundMembers as unknown as OpenRoundMemberLike[],
        prices,
      }
    );

    return apiResponse({ ...club, activeCommittedVolume, performance });
  } catch (error) {
    if (error instanceof ClubError && error.code === 'NOT_FOUND') {
      return notFoundError('Club');
    }
    console.error('Error fetching club:', error);
    return serverError();
  }
}

/**
 * PATCH /api/clubs/[slug]
 * Update club details (admin only)
 */
export async function PATCH(request: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const user = await requireAuth(request);

    const body = await request.json();
    const parsed = updateClubSchema.safeParse(body);

    if (!parsed.success) {
      return validationError(parsed.error.errors[0].message);
    }

    const description = parsed.data.description?.trim();
    const club = await ClubController.updateDetails(
      params.slug,
      {
        name: parsed.data.name.trim(),
        description: description ? description : null,
        isPublic: parsed.data.isPublic,
      },
      user.id
    );

    return apiResponse(club);
  } catch (error) {
    if (error instanceof AuthError) {
      return unauthorizedError(error.message);
    }
    if (error instanceof ClubError) {
      if (error.code === 'NOT_FOUND') {
        return notFoundError('Club');
      }
      if (error.code === 'FORBIDDEN') {
        return forbiddenError(error.message);
      }
      return apiError(error.code, error.message, 400);
    }
    console.error('Error updating club:', error);
    return serverError();
  }
}
