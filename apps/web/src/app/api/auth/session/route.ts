import { NextRequest } from 'next/server';
import { prisma } from '@prediction-club/db';
import { getAppSessionFromRequest } from '@/lib/app-session';
import { apiResponse } from '@/lib/api';
import { isSystemAdmin } from '@/lib/system-admin';

const signedOut = { authenticated: false, user: null, isSystemAdmin: false };

export async function GET(request: NextRequest) {
  const session = getAppSessionFromRequest(request);
  if (!session) {
    return apiResponse(signedOut);
  }

  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: {
      id: true,
      email: true,
      walletAddress: true,
      turnkeySubOrgId: true,
      turnkeyEndUserId: true,
    },
  });

  if (!user) {
    return apiResponse(signedOut);
  }

  if (user.turnkeySubOrgId && user.turnkeySubOrgId !== session.turnkeySubOrgId) {
    return apiResponse(signedOut);
  }

  return apiResponse({
    authenticated: true,
    user,
    isSystemAdmin: isSystemAdmin(user.id),
  });
}
