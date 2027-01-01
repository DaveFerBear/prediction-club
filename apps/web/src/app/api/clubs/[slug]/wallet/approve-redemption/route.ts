import { prisma } from '@prediction-club/db';
import { NextRequest } from 'next/server';
import { isAddress } from 'viem';
import { z } from 'zod';
import {
  apiError,
  apiResponse,
  forbiddenError,
  unauthorizedError,
  validationError,
} from '@/lib/api';
import { AuthError, requireAuth } from '@/lib/auth';
import { pendingRedemption } from '@/lib/club-redemption';
import { approveClubRedemption } from '@/lib/club-wallet-provisioning';

const approval = z
  .object({
    walletId: z.string().min(1),
    roundId: z.string().min(1),
    intent: z.enum(['approve-standard-redemption', 'approve-negative-risk-redemption']),
  })
  .strict();

export async function POST(request: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const user = await requireAuth(request);
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      return validationError('Expected a JSON approval request.');
    }
    const body = approval.safeParse(await request.json().catch(() => null));
    if (!body.success) return validationError('Select a winning prediction in Club Treasury.');
    const { walletId, roundId } = body.data;
    const wallet = await prisma.clubWallet.findFirst({
      where: {
        id: walletId,
        userId: user.id,
        isDisabled: false,
        provisioningStatus: 'READY',
        club: { slug: params.slug, members: { some: { userId: user.id, status: 'ACTIVE' } } },
      },
      select: {
        clubId: true,
        polymarketSafeAddress: true,
        turnkeyWalletAccountId: true,
        turnkeyWalletAddress: true,
      },
    });
    if (!wallet) return forbiddenError('Sign in as the active member who owns this club wallet.');
    const safe = wallet.polymarketSafeAddress;
    if (
      !user.turnkeySubOrgId ||
      !wallet.turnkeyWalletAccountId ||
      !isAddress(wallet.turnkeyWalletAddress) ||
      !safe ||
      !isAddress(safe)
    ) {
      return apiError(
        'WALLET_UNAVAILABLE',
        'This club wallet is incomplete. Check your wallet setup.',
        409
      );
    }
    const eligible = await pendingRedemption({
      clubId: wallet.clubId,
      userId: user.id,
      safe,
      roundId,
    });
    if (!eligible || body.data.intent !== `approve-${eligible.adapter}-redemption`) {
      return apiError(
        'NO_REDEMPTION',
        'The selected payout or its required permission changed. Refresh the treasury.',
        409
      );
    }
    await approveClubRedemption({
      adapter: eligible.adapter,
      organizationId: user.turnkeySubOrgId,
      walletAccountId: wallet.turnkeyWalletAccountId,
      walletAddress: wallet.turnkeyWalletAddress,
      safeAddress: safe,
    });
    return apiResponse({ walletId, roundId });
  } catch (error) {
    if (error instanceof AuthError) return unauthorizedError(error.message);
    return apiError(
      'APPROVAL_UNCONFIRMED',
      'Could not verify approval on Polygon. Refresh the treasury before retrying.',
      502
    );
  }
}
