import { NextRequest } from 'next/server';
import { ApplicationController, ApplicationError, ClubError } from '@/controllers';
import {
  apiResponse,
  apiError,
  notFoundError,
  forbiddenError,
  unauthorizedError,
  serverError,
} from '@/lib/api';
import { requireAuth, AuthError } from '@/lib/auth';

/**
 * POST /api/clubs/[slug]/applications/[appId]/(approve|decline)
 * Approve or decline a membership application
 */
export async function POST(
  request: NextRequest,
  { params }: { params: { slug: string; appId: string; decision: string } }
) {
  try {
    const user = await requireAuth(request);
    if (params.decision !== 'approve' && params.decision !== 'decline') {
      return notFoundError('Action');
    }

    const result = await ApplicationController.review({
      clubSlug: params.slug,
      applicationId: params.appId,
      adminUserId: user.id,
      decision: params.decision,
    });

    return apiResponse(result);
  } catch (error) {
    if (error instanceof AuthError) {
      return unauthorizedError(error.message);
    }
    if (error instanceof ClubError && error.code === 'NOT_FOUND') return notFoundError('Club');
    if (error instanceof ApplicationError) {
      switch (error.code) {
        case 'CLUB_NOT_FOUND':
        case 'APPLICATION_NOT_FOUND':
          return notFoundError(error.code === 'CLUB_NOT_FOUND' ? 'Club' : 'Application');
        case 'FORBIDDEN':
          return forbiddenError(error.message);
        case 'INVALID_STATUS':
          return apiError(error.code, error.message, 409);
        default:
          return apiError(error.code, error.message, 400);
      }
    }
    console.error('Error reviewing application:', error);
    return serverError();
  }
}
