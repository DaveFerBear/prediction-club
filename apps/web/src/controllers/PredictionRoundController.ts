import { assertBuyAmount, assertBuyBudget } from '@/lib/order-fees';
import { buyReservations } from '@/lib/buy-reservations';
import { newOrdersEnabled, ordersPausedMessage } from '@/lib/order-availability';
import { prisma, type PredictionRoundStatus } from '@prediction-club/db';
import {
  activeRoundWhere,
  effectiveRoundStatus,
  participatingMemberWhere,
  roundStatusWhere,
} from '@/lib/round-status';
import { isAddress, type Address } from 'viem';
import { reserveAgentDay } from '@/lib/agent-orders';
import { readTradingStatus, readV2TradingStatus } from '@/lib/polymarket-collateral';
import { agents } from '@/scripts/agents/agents.json';
import {
  GammaController,
  type MarketProtocol,
  matchesCtfOrder,
  matchesScheduledOrder,
} from './GammaController';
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
  viewerId: string | null;
  page?: number;
  pageSize?: number;
  status?: PredictionRoundStatus;
}

export class PredictionRoundController {
  /**
   * Create a new prediction round (commit funds to a market)
   */
  static async createPredictionRound(
    input: CreatePredictionRoundInput,
    scheduledSafe?: Address,
    scheduledProtocol?: MarketProtocol
  ) {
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
    const clubId = await this.getClubIdOrThrow(clubSlug, adminUserId);

    await this.requireAdminOrThrow(clubId, adminUserId);

    if (scheduledSafe) assertBuyAmount(commitAmount);
    const market = await GammaController.getMarket(marketId);
    if (scheduledProtocol) {
      const hours = agents.find((agent) => agent.enabled && agent.clubSlug === clubSlug)?.strategy
        .maxHoursToResolution;
      if (
        !scheduledSafe ||
        !hours ||
        (scheduledProtocol === 'v2' && process.env.AGENT_PROTOCOL_V2 !== 'true')
      )
        throw new LedgerError('AGENT_SCOPE', 'Scheduled market protocol is not enabled.');
      if (!matchesScheduledOrder(market, scheduledProtocol, input, hours))
        throw new LedgerError('UNSUPPORTED_MARKET', 'Scheduled market or outcome changed.');
    } else if (!matchesCtfOrder(market, input)) {
      throw new LedgerError('UNSUPPORTED_MARKET', 'Select an open CTF market and a valid outcome.');
    }

    if (scheduledSafe) await assertBuyBudget(input, scheduledProtocol);
    // Scheduled orders can reserve only the verified agent owner's balance.
    // The Safe is a separate internal argument, never a field from an HTTP request.
    const activeMembers = scheduledSafe
      ? [{ userId: adminUserId }]
      : await ClubController.getActiveMembers(clubId);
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
        clubId,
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

    const predictionRound = await prisma.$transaction(
      async (tx) => {
        // Redemption sweeps a Safe's entire condition. Serialize concurrent web
        // and agent requests on the club row before checking for an open round.
        await tx.$queryRaw`SELECT id FROM "Club" WHERE id = ${clubId} FOR UPDATE`;
        const createdAt = scheduledSafe
          ? await reserveAgentDay(
              tx,
              input,
              clubId,
              scheduledSafe,
              clubWalletByUser.get(adminUserId)
            )
          : undefined;
        const overlapping = await tx.predictionRound.findFirst({
          where: {
            clubId,
            conditionId: { equals: conditionId, mode: 'insensitive' },
            ...activeRoundWhere,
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
        const pending = scheduledSafe
          ? await buyReservations(tx, clubId, memberIds)
          : await tx.ledgerEntry.findMany({
              where: {
                clubId,
                userId: { in: memberIds },
                asset: 'pUSD',
                type: 'COMMIT',
                predictionRound: roundStatusWhere('PENDING'),
              },
              select: { userId: true, amount: true },
            });
        // Serialize withdrawals with stake reservations. Capture holds first,
        // then read chain balances so a just-confirmed transfer cannot be spent again.
        const withdrawals = await tx.withdrawal.findMany({
          where: {
            clubWalletId: { in: [...clubWalletByUser.values()].map((w) => w.id) },
            status: 'PENDING',
            asset: 'pUSD',
          },
          select: { amount: true, clubWallet: { select: { userId: true } } },
        });
        // Legacy USDC.e ledger entries and old READY flags cannot establish current
        // buying power. Check each member without submitting approvals or wrapping funds.
        const balances = await Promise.all(
          Array.from(clubWalletByUser, async ([userId, { safeAddress }]) => {
            if (!isAddress(safeAddress))
              throw new LedgerError('INVALID_SAFE', 'Invalid club Safe address');
            const trading =
              scheduledProtocol === 'v2'
                ? await readV2TradingStatus(safeAddress)
                : await readTradingStatus(safeAddress);
            if (!trading.ready) {
              throw new LedgerError(
                'APPROVALS_REQUIRED',
                'A member needs to update trading approvals in the club treasury.'
              );
            }
            return [userId, trading.balance] as const;
          })
        );

        const available = new Map(balances);
        for (const row of withdrawals) {
          const id = row.clubWallet.userId;
          available.set(id, (available.get(id) ?? 0n) - BigInt(row.amount));
        }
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
        if (
          scheduledSafe &&
          (!parsedMarketEndAt || parsedMarketEndAt.getTime() <= Date.now() + 120_000)
        )
          throw new LedgerError('MARKET_CLOSING', 'Insufficient time to submit this order.');
        const created = await tx.predictionRound.create({
          data: {
            createdAt,
            clubId,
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
            clubId,
            userId: member.userId,
            predictionRoundId: created.id,
            type: 'COMMIT',
            amount: `-${commitAmount}`,
            asset: 'pUSD',
            metadata: scheduledSafe
              ? { protocol: scheduledProtocol ?? 'v1', source: 'scheduled-agent' }
              : undefined,
            txHash: undefined,
          })),
          tx as Parameters<typeof LedgerController.createEntries>[1]
        );

        return created;
      },
      { timeout: 15000 }
    );

    return predictionRound;
  }

  /**
   * List prediction rounds for a club
   */
  static async listPredictionRounds(input: ListPredictionRoundsInput) {
    const { clubSlug, page = 1, pageSize = 20, status } = input;
    const clubId = await this.getClubIdOrThrow(clubSlug, input.viewerId);

    const skip = (page - 1) * pageSize;
    const where = { clubId, ...roundStatusWhere(status) };

    const [predictionRounds, total] = await Promise.all([
      prisma.predictionRound.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          createdByUserId: true,
          targetOutcome: true,
          targetTokenId: true,
          conditionId: true,
          marketId: true,
          marketSlug: true,
          marketTitle: true,
          commentary: true,
          marketEndAt: true,
          status: true,
          outcome: true,
          resolvedAt: true,
          settledAt: true,
          stakeTotal: true,
          createdAt: true,
          members: {
            where: participatingMemberWhere,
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
        status: effectiveRoundStatus(round),
        _count: { members: members.length },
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

  private static async getClubIdOrThrow(slug: string, viewerId: string | null) {
    try {
      return await ClubController.getVisibleClubId(slug, viewerId);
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
