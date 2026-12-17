import type { NextRequest } from 'next/server';
import { ApplicationController } from '@/controllers';
import { apiResponse, serverError, unauthorizedError } from '@/lib/api';
import { AuthError, requireAuth } from '@/lib/auth';

// An applicant can check their own request without access to a private roster.
// Unknown slugs and clubs with no request from this user both return null.
export async function GET(request: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const user = await requireAuth(request);
    const status = await ApplicationController.viewerStatus(params.slug, user.id);
    return apiResponse({ status });
  } catch (error) {
    if (error instanceof AuthError) return unauthorizedError(error.message);
    return serverError();
  }
}
