import { newOrdersEnabled, ordersPausedMessage } from '@/lib/order-availability';
import { prisma } from '@prediction-club/db';
import { isAddress } from 'viem';
import { readTradingStatus } from '@/lib/polymarket-collateral';
import { GammaController, matchesCtfOrder } from './GammaController';
import { ClubController, ClubError } from './ClubController';
import { ClubWalletController, ClubWalletError } from './ClubWalletController';
import { LedgerController, LedgerError } from './LedgerController';

export interface CreatePredictionRoundInput {
  clubSlug: string;
  conditionId: string;
  marketId: string;
  marketSlug: string;
  marketTitle?: string;
  marketEndAt?: string;
  commentary?: string;
  commitAmount: string;
  targetTokenId: string;
  targetOutcome: string;
  adminUserId: string;
}

export interface ListPredictionRoundsInput {
  clubSlug: string;
  page?: number;
  pageSize?: number;
  status?: string;
}

export class PredictionRoundController {
  /**
   * Create a new prediction round (commit funds to a market)
   */
  static async createPredictionRound(input: CreatePredictionRoundInput) {
    if (!newOrdersEnabled) throw new LedgerError('ORDERS_PAUSED', ordersPausedMessage);
    const {
      clubSlug,
      conditionId,
      marketId,
      marketSlug,
      marketTitle,
      marketEndAt,
      commentary,
      commitAmount,
      targetTokenId,
      targetOutcome,
      adminUserId,
    } = input;
    const club = await this.getClubOrThrow(clubSlug);

    await this.requireAdminOrThrow(club.id, adminUserId);

    const market = await GammaController.getMarket(marketId);
    if (!matchesCtfOrder(market, input)) {
      throw new LedgerError('UNSUPPORTED_MARKET', 'Select an open CTF market and a valid outcome.');
    }

    const activeMembers = await ClubController.getActiveMembers(club.id);
    if (activeMembers.length === 0) {
      throw new LedgerError('NO_ACTIVE_MEMBERS', 'No active members in this club');
    }

    const stakeTotal = (BigInt(commitAmount) * BigInt(activeMembers.length)).toString();
    const parsedMarketEndAt = (() => {
      if (!marketEndAt) return null;
      const parsed = new Date(marketEndAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new LedgerError('INVALID_MARKET_END_AT', 'Invalid market end time');
      }
      return parsed;
    })();

    const memberIds = activeMembers.map((member) => member.userId);
    let clubWalletByUser: Map<
      string,
      {
        id: string;
        safeAddress: string;
      }
    >;
    try {
      const wallets = await ClubWalletController.requireActiveClubWallets({
        clubId: club.id,
        userIds: memberIds,
      });
      clubWalletByUser = new Map(
        Array.from(wallets.entries()).map(([userId, wallet]) => [
          userId,
          { id: wallet.id, safeAddress: wallet.polymarketSafeAddress ?? '' },
        ])
      );
    } catch (error) {
      if (error instanceof ClubWalletError) {
        throw new LedgerError(error.code, error.message);
      }
      throw error;
    }

    // Legacy USDC.e ledger entries and old READY flags cannot establish current
    // buying power. Check each member without submitting approvals or wrapping funds.
    const balances = await Promise.all(
      Array.from(clubWalletByUser, async ([userId, { safeAddress }]) => {
        if (!isAddress(safeAddress))
          throw new LedgerError('INVALID_SAFE', 'Invalid club Safe address');
        const trading = await readTradingStatus(safeAddress);
        if (!trading.ready) {
          throw new LedgerError(
            'APPROVALS_REQUIRED',
            'A member needs to update trading approvals in the club treasury.'
          );
        }
        return [userId, trading.balance] as const;
      })
    );

    const predictionRound = await prisma.$transaction(async (tx) => {
      // Redemption sweeps a Safe's entire condition. Serialize concurrent web
      // and agent requests on the club row before checking for an open round.
      await tx.$queryRaw`SELECT id FROM "Club" WHERE id = ${club.id} FOR UPDATE`;
      const overlapping = await tx.predictionRound.findFirst({
        where: {
          clubId: club.id,
          conditionId: { equals: conditionId, mode: 'insensitive' },
          status: { in: ['PENDING', 'COMMITTED', 'RESOLVED'] },
        },
        select: { id: true },
      });
      if (overlapping) {
        throw new LedgerError(
          'ACTIVE_CONDITION',
          'This club already has an unsettled prediction for this market.'
        );
      }

      // A pending BUY may still be absent from the on-chain balance. Reserve
      // its full budget under the same club lock as the new commitments.
      const pending = await tx.ledgerEntry.findMany({
        where: {
          clubId: club.id,
          userId: { in: memberIds },
          asset: 'pUSD',
          type: 'COMMIT',
          predictionRound: { status: 'PENDING' },
        },
        select: { userId: true, amount: true },
      });
      const available = new Map(balances);
      for (const entry of pending) {
        const signedAmount = BigInt(entry.amount);
        if (signedAmount >= 0n)
          throw new LedgerError('INVALID_COMMIT', 'Invalid pending commitment.');
        available.set(entry.userId, (available.get(entry.userId) ?? 0n) + signedAmount);
      }
      if (memberIds.some((userId) => (available.get(userId) ?? 0n) < BigInt(commitAmount))) {
        throw new LedgerError(
          'INSUFFICIENT_PUSD',
          'A member has insufficient pUSD available after pending commitments.'
        );
      }
      const created = await tx.predictionRound.create({
        data: {
          clubId: club.id,
          createdByUserId: adminUserId,
          conditionId: conditionId.toLowerCase(),
          marketId,
          marketSlug,
          marketTitle,
          marketEndAt: parsedMarketEndAt,
          commentary,
          targetTokenId,
          targetOutcome,
          stakeTotal,
          status: 'PENDING',
          members: {
            create: activeMembers.map((m) => ({
              userId: m.userId,
              commitAmount,
            })),
          },
        },
        include: {
          members: true,
        },
      });

      await LedgerController.createEntries(
        activeMembers.map((member) => ({
          safeAddress: clubWalletByUser.get(member.userId)?.safeAddress ?? '',
          clubWalletId: clubWalletByUser.get(member.userId)?.id ?? null,
          clubId: club.id,
          userId: member.userId,
          predictionRoundId: created.id,
          type: 'COMMIT',
          amount: `-${commitAmount}`,
          asset: 'pUSD',
          metadata: undefined,
          txHash: undefined,
        })),
        tx as Parameters<typeof LedgerController.createEntries>[1]
      );

      return created;
    });

    return predictionRound;
  }

  /**
   * List prediction rounds for a club
   */
  static async listPredictionRounds(input: ListPredictionRoundsInput) {
    const { clubSlug, page = 1, pageSize = 20, status } = input;
    const club = await this.getClubOrThrow(clubSlug);

    const skip = (page - 1) * pageSize;
    const where: Record<string, unknown> = { clubId: club.id };

    if (status) {
      where.status = status;
    }

    const [predictionRounds, total] = await Promise.all([
      prisma.predictionRound.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        include: {
          _count: {
            select: { members: true },
          },
          members: {
            select: { orderPrice: true, commitAmount: true, pnlAmount: true },
          },
        },
      }),
      prisma.predictionRound.count({ where }),
    ]);

    const items = predictionRounds.map((round) => {
      const { members, ...rest } = round;
      const orderPrice = members.find((m) => m.orderPrice != null)?.orderPrice ?? null;
      let totalCommit = 0n;
      let totalPnl = 0n;
      for (const m of members) {
        totalCommit += BigInt(m.commitAmount ?? '0');
        totalPnl += BigInt(m.pnlAmount ?? '0');
      }
      return {
        ...rest,
        orderPrice: orderPrice?.toString() ?? null,
        totalCommit: totalCommit.toString(),
        totalPnl: totalPnl.toString(),
      };
    });

    return {
      items,
      total,
      page,
      pageSize,
      hasMore: skip + predictionRounds.length < total,
    };
  }

  private static async getClubOrThrow(slug: string) {
    try {
      return await ClubController.getBySlug(slug);
    } catch (error) {
      if (error instanceof ClubError && error.code === 'NOT_FOUND') {
        throw new LedgerError('CLUB_NOT_FOUND', 'Club not found');
      }
      throw error;
    }
  }

  private static async requireAdminOrThrow(clubId: string, userId: string) {
    try {
      await ClubController.requireAdmin(clubId, userId);
    } catch (error) {
      if (error instanceof ClubError && error.code === 'FORBIDDEN') {
        throw new LedgerError('FORBIDDEN', 'Only club admins can perform this action');
      }
      throw error;
    }
  }
}

export const PredictionRoundError = LedgerError;
