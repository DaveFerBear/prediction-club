import { NextRequest } from 'next/server';
import { z } from 'zod';
import { ApplicationController, ClubController, ClubError, LedgerController } from '@/controllers';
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
import { loadClubPerformance } from '@/lib/club-performance';

const updateClubSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).nullish(),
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
    const [activeCommittedVolume, byClub, application] = await Promise.all([
      LedgerController.getClubActiveCommitVolume({ clubId: club.id }),
      loadClubPerformance([club.id]),
      viewer ? ApplicationController.viewerApplication(params.slug, viewer.id) : null,
    ]);
    const performance = byClub.get(club.id);
    return apiResponse({
      ...club,
      activeCommittedVolume,
      performance,
      viewerApplicationStatus: application?.status ?? null,
      viewerPendingApplicationId: application?.id ?? null,
    });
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
