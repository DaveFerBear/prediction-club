import { newOrdersEnabled, ordersPausedMessage } from '@/lib/order-availability';
import { NextRequest } from 'next/server';
import { clubWalletSummary } from '@/lib/club-wallet-summary';
import { ClubController, ClubError, ClubWalletController, ClubWalletError } from '@/controllers';
import {
  apiError,
  apiResponse,
  forbiddenError,
  notFoundError,
  serverError,
  unauthorizedError,
} from '@/lib/api';
import { AuthError, requireAuth } from '@/lib/auth';

export async function POST(request: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const user = await requireAuth(request);
    if (!newOrdersEnabled) return apiError('ORDERS_PAUSED', ordersPausedMessage, 503);
    const club = await ClubController.getBySlug(params.slug);

    const member = club.members.find((clubMember) => clubMember.userId === user.id);
    if (!member || member.status !== 'ACTIVE') {
      return forbiddenError('You must be an active member to initialize a club wallet');
    }

    const wallet = await ClubWalletController.ensureClubWallet({
      userId: user.id,
      clubId: club.id,
      refreshApprovals: true,
    });

    return apiResponse({ wallet: await clubWalletSummary(wallet) });
  } catch (error) {
    if (error instanceof AuthError) {
      return unauthorizedError(error.message);
    }
    if (error instanceof ClubWalletError) {
      return apiError(error.code, error.message, 400);
    }
    if (error instanceof ClubError) {
      return notFoundError('Club');
    }
    console.error('Error initializing club wallet:', error);
    return serverError();
  }
}
