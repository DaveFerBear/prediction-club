import { NextRequest } from 'next/server';
import { clubWalletSummary } from '@/lib/club-wallet-summary';
import { ClubController, ClubError } from '@/controllers';
import {
  apiResponse,
  forbiddenError,
  notFoundError,
  serverError,
  unauthorizedError,
} from '@/lib/api';
import { AuthError, requireAuth } from '@/lib/auth';
import { prisma } from '@prediction-club/db';

export async function GET(request: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const user = await requireAuth(request);
    const club = await ClubController.getForViewer(params.slug, user.id);
    if (!club.members.some((member) => member.user.id === user.id)) {
      return forbiddenError('You must be an active member to view this club wallet');
    }

    const wallet = await prisma.clubWallet.findUnique({
      where: {
        userId_clubId: {
          userId: user.id,
          clubId: club.id,
        },
      },
      select: {
        id: true,
        userId: true,
        clubId: true,
        turnkeyWalletAddress: true,
        polymarketSafeAddress: true,
        provisioningStatus: true,
        provisioningError: true,
        turnkeyWalletAccountId: true,
        isDisabled: true,
        createdAt: true,
      },
    });

    if (!wallet) {
      return apiResponse({ wallet: null });
    }

    return apiResponse({ wallet: await clubWalletSummary(wallet) });
  } catch (error) {
    if (error instanceof AuthError) {
      return unauthorizedError(error.message);
    }
    if (error instanceof ClubError) {
      return notFoundError('Club');
    }
    console.error('Error loading club wallet:', error);
    return serverError();
  }
}
