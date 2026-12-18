import type { NextRequest } from 'next/server';
import { ApplicationController } from '@/controllers';
import { apiResponse, notFoundError, serverError, unauthorizedError } from '@/lib/api';
import { AuthError, requireAuth } from '@/lib/auth';

export async function DELETE(
  request: NextRequest,
  { params }: { params: { slug: string; appId: string } }
) {
  try {
    const user = await requireAuth(request);
    const cancelled = await ApplicationController.cancel(params.slug, params.appId, user.id);
    if (!cancelled) return notFoundError('Pending request');
    return apiResponse({ status: null });
  } catch (error) {
    if (error instanceof AuthError) return unauthorizedError(error.message);
    return serverError();
  }
}
