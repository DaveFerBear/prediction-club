import { NextRequest } from 'next/server';
import { prisma } from '@prediction-club/db';
import { apiResponse, serverError, unauthorizedError } from '@/lib/api';
import { AuthError, requireAuth } from '@/lib/auth';
import { activeRoundWhere, participatingMemberWhere } from '@/lib/round-status';

export async function GET(request: NextRequest) {
  try {
    const user = await requireAuth(request);

    const wallets = await prisma.clubWallet.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        polymarketSafeAddress: true,
        turnkeyWalletAddress: true,
        provisioningStatus: true,
        provisioningError: true,
        isDisabled: true,
        createdAt: true,
        club: {
          select: {
            id: true,
            name: true,
            slug: true,
            isPublic: true,
            members: {
              where: { userId: user.id, status: 'ACTIVE' },
              select: { id: true },
            },
          },
        },
      },
    });

    const addresses = wallets
      .map((wallet) => wallet.polymarketSafeAddress)
      .filter((address): address is string => Boolean(address));
    const activeClubIds = wallets
      .filter((wallet) => wallet.club.members.length > 0)
      .map((wallet) => wallet.club.id);
    const [entries, stakes] = await Promise.all([
      prisma.ledgerEntry.findMany({
        where: { userId: user.id, safeAddress: { in: addresses } },
        select: { safeAddress: true, amount: true },
      }),
      prisma.predictionRoundMember.findMany({
        where: {
          ...participatingMemberWhere,
          userId: user.id,
          settledAt: null,
          predictionRound: { ...activeRoundWhere, clubId: { in: activeClubIds } },
        },
        select: { commitAmount: true, predictionRound: { select: { clubId: true } } },
      }),
    ]);

    // Stakes have already been deducted from the recorded balance.
    const stakesByClub = new Map<string, bigint>();
    let inPredictions = 0n;
    for (const stake of stakes) {
      const { clubId } = stake.predictionRound;
      const amount = BigInt(stake.commitAmount);
      stakesByClub.set(clubId, (stakesByClub.get(clubId) ?? 0n) + amount);
      inPredictions += amount;
    }

    const balanceByAddress = new Map<string, bigint>();
    for (const entry of entries) {
      const next = (balanceByAddress.get(entry.safeAddress) ?? 0n) + BigInt(entry.amount);
      balanceByAddress.set(entry.safeAddress, next);
    }

    return apiResponse({
      inPredictions: inPredictions.toString(),
      wallets: wallets.map((wallet) => ({
        id: wallet.id,
        club:
          wallet.club.isPublic || wallet.club.members.length > 0
            ? { id: wallet.club.id, name: wallet.club.name, slug: wallet.club.slug }
            : null,
        walletAddress: wallet.polymarketSafeAddress,
        turnkeyWalletAddress: wallet.turnkeyWalletAddress,
        provisioningStatus: wallet.provisioningStatus,
        provisioningError: wallet.provisioningError,
        isDisabled: wallet.isDisabled,
        inPredictions:
          wallet.club.members.length > 0
            ? (stakesByClub.get(wallet.club.id) ?? 0n).toString()
            : null,
        balance: wallet.polymarketSafeAddress
          ? (balanceByAddress.get(wallet.polymarketSafeAddress) ?? 0n).toString()
          : '0',
        createdAt: wallet.createdAt,
      })),
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return unauthorizedError(error.message);
    }
    console.error('Error loading profile wallets:', error);
    return serverError();
  }
}
