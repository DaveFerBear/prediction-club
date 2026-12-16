import { pendingRepair, type Redemption } from '../worker-state';
import { prisma, Prisma, type LedgerEntryType } from '@prediction-club/db';
import {
  pendingRoundSelect,
  roundMemberSelect,
  type PendingRound,
  type RoundMember,
  type MemberPayout,
  type MemberOrder,
  type MarketResolution,
} from '../types/chainworker-db';

// Each phase walks a bounded snapshot of creation times. The tie-breaker survives
// rows leaving the queue, and new arrivals cannot postpone the next sweep forever.
function roundQueue(where: Prisma.PredictionRoundWhereInput) {
  let cursor: { createdAt: Date; id: string; through: Date } | undefined;

  return async (batchSize: number): Promise<PendingRound[]> => {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1)
      throw new Error('Invalid round batch size');
    const through = cursor?.through ?? new Date();
    const page = await prisma.predictionRound.findMany({
      where: {
        ...where,
        settledAt: null,
        createdAt: { lte: through },
        OR: cursor
          ? [
              { createdAt: { gt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { gt: cursor.id } },
            ]
          : undefined,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: batchSize + 1,
      select: pendingRoundSelect,
    });

    if (page.length > batchSize) {
      page.pop();
      const { createdAt, id } = page[batchSize - 1];
      cursor = { createdAt, id, through };
    } else {
      cursor = undefined;
    }
    return page;
  };
}

export class ChainWorkerDBController {
  static readonly listRoundsToResolve = roundQueue({ status: 'COMMITTED' });
  static readonly listRoundsToRedeem = roundQueue({ status: 'RESOLVED' });
  static readonly listRoundsToExecute = roundQueue({
    status: 'PENDING',
    // Legacy USDC.e intents predate the cutover. Never replay them.
    ledgerEntries: {
      some: { type: 'COMMIT', asset: 'pUSD' },
      none: { type: 'COMMIT', asset: { not: 'pUSD' } },
    },
  });

  static async getRoundMembers(roundId: string): Promise<RoundMember[]> {
    const members = await prisma.predictionRoundMember.findMany({
      where: { predictionRoundId: roundId },
      orderBy: { id: 'asc' },
      select: roundMemberSelect,
    });

    if (members.length === 0) {
      return [];
    }

    const round = await prisma.predictionRound.findUnique({
      where: { id: roundId },
      select: { clubId: true },
    });
    if (!round) {
      return [];
    }

    const userIds = members.map((member) => member.userId);
    const clubWallets = await prisma.clubWallet.findMany({
      where: {
        clubId: round.clubId,
        userId: { in: userIds },
      },
      select: {
        id: true,
        userId: true,
        turnkeyWalletAddress: true,
        polymarketSafeAddress: true,
        polymarketApiKeyId: true,
        polymarketApiSecret: true,
        polymarketApiPassphrase: true,
        provisioningStatus: true,
        isDisabled: true,
        turnkeyWalletAccountId: true,
        turnkeyDelegatedUserId: true,
        turnkeyPolicyId: true,
      },
    });
    const walletByUserId = new Map(clubWallets.map((wallet) => [wallet.userId, wallet]));

    return members.map((member) => ({
      ...member,
      clubWallet: walletByUserId.get(member.userId) ?? null,
    }));
  }

  static async markRoundCommitted(roundId: string) {
    await prisma.predictionRound.update({
      where: { id: roundId, status: 'PENDING' },
      data: { status: 'COMMITTED' },
    });
  }

  static async markRoundResolved(roundId: string, resolution: MarketResolution) {
    const now = new Date();
    await prisma.predictionRound.update({
      where: { id: roundId, status: 'COMMITTED', settledAt: null },
      data: {
        status: 'RESOLVED',
        outcome: resolution.outcome ?? null,
        resolvedAt: resolution.resolvedAt ?? now,
        redemptionError: null,
      },
    });
  }

  static async markRoundRedemptionError(roundId: string, errorMessage: string) {
    await prisma.predictionRound.updateMany({
      where: { id: roundId, status: 'RESOLVED', settledAt: null },
      data: {
        redemptionError: errorMessage,
      },
    });
  }

  static async cancelRoundAndRevertCommits(
    roundId: string,
    reason: string,
    rejectedMemberId?: string
  ) {
    const now = new Date();

    await prisma.$transaction(async (tx) => {
      // Guard against a concurrent claim or a second cancellation. A definitive
      // FOK rejection is the only submission that can be safely reversed.
      await tx.predictionRound.update({
        where: { id: roundId, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });
      if (rejectedMemberId) {
        await tx.predictionRoundMember.update({
          where: {
            id: rejectedMemberId,
            predictionRoundId: roundId,
            orderId: null,
            orderStatus: 'SUBMITTING',
          },
          data: { orderStatus: 'REJECTED' },
        });
      }
      const submitted = await tx.predictionRoundMember.findFirst({
        where: {
          predictionRoundId: roundId,
          OR: [
            { orderId: { not: null } },
            {
              orderStatus: { not: null },
              ...(rejectedMemberId ? { id: { not: rejectedMemberId } } : {}),
            },
          ],
        },
        select: { id: true },
      });
      if (submitted) throw new Error('Cannot reverse a round with an outstanding submission');
      const commits = await tx.ledgerEntry.findMany({
        where: {
          predictionRoundId: roundId,
          type: 'COMMIT',
        },
        select: {
          id: true,
          safeAddress: true,
          clubWalletId: true,
          clubId: true,
          userId: true,
          amount: true,
          asset: true,
        },
      });

      const existingReversals = await tx.ledgerEntry.findMany({
        where: {
          predictionRoundId: roundId,
          type: 'ADJUSTMENT',
        },
        select: {
          userId: true,
          amount: true,
          metadata: true,
        },
      });

      const reversalKeys = new Set(
        existingReversals
          .filter((entry) => {
            if (!entry.metadata || typeof entry.metadata !== 'object') return false;
            return (
              (entry.metadata as Record<string, unknown>).source ===
              'prediction-round-cancelled-reversal'
            );
          })
          .map((entry) => `${entry.userId}:${entry.amount}`)
      );

      const reversals = commits.flatMap((entry) => {
        const absolute = (() => {
          const value = BigInt(entry.amount);
          return (value < 0n ? -value : value).toString();
        })();
        const key = `${entry.userId}:${absolute}`;
        if (reversalKeys.has(key)) return [];

        return [
          {
            safeAddress: entry.safeAddress,
            clubWalletId: entry.clubWalletId,
            clubId: entry.clubId,
            userId: entry.userId,
            predictionRoundId: roundId,
            type: 'ADJUSTMENT' as LedgerEntryType,
            amount: absolute,
            asset: entry.asset,
            metadata: {
              source: 'prediction-round-cancelled-reversal',
              reason,
            } satisfies Prisma.InputJsonValue,
            createdAt: now,
          },
        ];
      });

      if (reversals.length > 0) {
        await tx.ledgerEntry.createMany({ data: reversals });
      }
    });
  }

  // A lost response or interrupted DB write must never trigger a second BUY.
  static async claimOrder(memberId: string) {
    await prisma.$transaction(async (tx) => {
      const member = await tx.predictionRoundMember.findUniqueOrThrow({
        where: { id: memberId },
        select: { predictionRoundId: true },
      });
      await tx.predictionRound.update({
        where: { id: member.predictionRoundId, status: 'PENDING' },
        data: { updatedAt: new Date() },
      });
      await tx.predictionRoundMember.update({
        where: { id: memberId, orderStatus: null, orderId: null },
        data: { orderStatus: 'SUBMITTING' },
      });
    });
  }

  static async saveRedemption(memberId: string, receipt: Redemption) {
    await prisma.predictionRoundMember.update({
      where: { id: memberId, redemptionTxHash: null, settledAt: null },
      data: {
        redemptionTxHash: receipt.redemptionTxHash,
        redeemedAmount: receipt.payoutAmount,
        redeemedAt: receipt.redeemedAt,
      },
    });
  }

  // Keep the previous ledger, P&L and settlement timestamps intact until all
  // wallets have verified receipts and the replacement transaction can commit.
  static async saveRepairRedemption(memberId: string, receipt: Redemption) {
    await prisma.predictionRoundMember.update({
      where: {
        id: memberId,
        predictionRound: { status: 'SETTLED' },
        redemptionTxHash: null,
        redeemedAt: null,
        redeemedAmount: '0',
      },
      data: {
        redemptionTxHash: receipt.redemptionTxHash,
        redeemedAmount: receipt.payoutAmount,
        redeemedAt: receipt.redeemedAt,
        redemptionError: pendingRepair,
      },
    });
  }

  static async updateMemberOrder(memberId: string, order: MemberOrder) {
    await prisma.predictionRoundMember.update({
      where: { id: memberId },
      data: {
        orderId: order.orderId,
        orderStatus: order.orderStatus ?? null,
        orderSide: order.orderSide ?? null,
        orderPrice: order.orderPrice ?? null,
        orderSize: order.orderSize ?? null,
        orderSizeMatched: order.orderSizeMatched ?? null,
        orderType: order.orderType ?? null,
        orderOutcome: order.orderOutcome ?? null,
        orderCreatedAt: order.orderCreatedAt ?? null,
        orderTxHashes: order.orderTxHashes ?? Prisma.JsonNull,
        orderMakingAmount: order.orderMakingAmount ?? null,
        orderTakingAmount: order.orderTakingAmount ?? null,
      },
    });
  }

  static async settleRound(
    round: PendingRound,
    members: RoundMember[],
    payouts: MemberPayout[],
    resolution: MarketResolution,
    options: {
      replaceExistingPayouts?: boolean;
      payoutSource?: string;
    } = {}
  ) {
    const payoutByUser = new Map(payouts.map((payout) => [payout.userId, payout]));
    const missing = members.filter((member) => !payoutByUser.has(member.userId));
    if (missing.length > 0) {
      throw new Error(`Missing payouts for ${missing.length} members.`);
    }

    const now = new Date();
    const replaceExistingPayouts = options.replaceExistingPayouts ?? false;
    const payoutSource = options.payoutSource ?? 'polymarket-redemption';

    await prisma.$transaction(async (tx) => {
      // Claim the transition before writing ledger rows, within the same transaction.
      if (!replaceExistingPayouts) {
        await tx.predictionRound.update({
          where: { id: round.id, status: 'RESOLVED', settledAt: null },
          data: { status: 'SETTLED', settledAt: now },
        });
      }
      const hashes = payouts.flatMap((p) =>
        p.redemptionTxHash ? [p.redemptionTxHash.toLowerCase()] : []
      );
      if (hashes.length > 0) {
        const duplicate = await tx.predictionRoundMember.findFirst({
          where: {
            predictionRoundId: { not: round.id },
            redemptionTxHash: { in: hashes, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (duplicate || new Set(hashes).size !== hashes.length) {
          throw new Error('Redemption receipt already assigned to another payout');
        }
      }
      if (replaceExistingPayouts) {
        await tx.ledgerEntry.deleteMany({
          where: {
            predictionRoundId: round.id,
            type: 'PAYOUT',
          },
        });
      }

      const existingPayouts = await tx.ledgerEntry.findMany({
        where: {
          predictionRoundId: round.id,
          type: 'PAYOUT',
        },
        select: { userId: true },
      });
      const existingPayoutUsers = new Set(existingPayouts.map((entry) => entry.userId));

      const ledgerEntries: Array<{
        safeAddress: string;
        clubWalletId?: string | null;
        clubId: string;
        userId: string;
        predictionRoundId: string;
        type: LedgerEntryType;
        amount: string;
        asset: string;
        metadata?: Prisma.InputJsonValue;
        txHash?: string | null;
        createdAt?: Date;
      }> = [];

      const memberUpdates = members.map((member) => {
        const payout = payoutByUser.get(member.userId);
        if (!payout) return null;
        const payoutAmount = payout.payoutAmount;
        const pnlAmount =
          payout.pnlAmount ?? (BigInt(payoutAmount) - BigInt(member.commitAmount)).toString();
        const redeemedAmount = payout.redeemedAmount ?? payoutAmount;

        if (!existingPayoutUsers.has(member.userId) && BigInt(payoutAmount) > 0n) {
          const safeAddress = member.clubWallet?.polymarketSafeAddress;
          if (!safeAddress) {
            throw new Error(`Missing club wallet for user ${member.userId}`);
          }
          const clubWalletId = member.clubWallet?.id;
          ledgerEntries.push({
            safeAddress,
            clubWalletId,
            clubId: round.clubId,
            userId: member.userId,
            predictionRoundId: round.id,
            type: 'PAYOUT',
            amount: payoutAmount,
            asset: payout.asset ?? 'USDC.e',
            txHash: payout.redemptionTxHash ?? null,
            metadata: { source: payoutSource } as Prisma.InputJsonValue,
            createdAt: now,
          });
        }

        if (member.settledAt && !replaceExistingPayouts) {
          return null;
        }

        return tx.predictionRoundMember.update({
          where: {
            id: member.id,
            ...(replaceExistingPayouts && {
              redemptionError: pendingRepair,
              redemptionTxHash: payout.redemptionTxHash,
              redeemedAmount,
            }),
          },
          data: {
            payoutAmount,
            pnlAmount,
            redeemedAmount,
            redemptionTxHash: payout.redemptionTxHash ?? null,
            redemptionError: null,
            redeemedAt:
              payout.redeemedAt ?? (BigInt(payoutAmount) > 0n ? now : (member.redeemedAt ?? now)),
            settledAt: member.settledAt ?? now,
          },
        });
      });

      if (ledgerEntries.length > 0) {
        await tx.ledgerEntry.createMany({ data: ledgerEntries });
      }

      const updates = memberUpdates.filter(Boolean);
      if (updates.length > 0) {
        await Promise.all(updates);
      }

      await tx.predictionRound.update({
        where: { id: round.id, status: 'SETTLED' },
        data: {
          status: 'SETTLED',
          outcome: resolution.outcome ?? null,
          resolvedAt: resolution.resolvedAt ?? round.resolvedAt ?? now,
          settledAt: round.settledAt ?? now,
          redemptionError: null,
        },
      });
    });
  }

  static async syncSettledRoundPayouts(
    round: PendingRound,
    members: RoundMember[],
    payouts: MemberPayout[]
  ): Promise<{ updatedMembers: number; createdPayoutEntries: number }> {
    const payoutByUser = new Map(payouts.map((payout) => [payout.userId, payout]));
    const missing = members.filter((member) => !payoutByUser.has(member.userId));
    if (missing.length > 0) {
      throw new Error(`Missing payouts for ${missing.length} members.`);
    }

    const now = new Date();

    return prisma.$transaction(async (tx) => {
      const existingPayouts = await tx.ledgerEntry.findMany({
        where: {
          predictionRoundId: round.id,
          type: 'PAYOUT',
        },
        select: { userId: true },
      });
      const existingPayoutUsers = new Set(existingPayouts.map((entry) => entry.userId));

      const ledgerEntries: Array<{
        safeAddress: string;
        clubWalletId?: string | null;
        clubId: string;
        userId: string;
        predictionRoundId: string;
        type: LedgerEntryType;
        amount: string;
        asset: string;
        metadata?: Prisma.InputJsonValue;
        txHash?: string | null;
        createdAt?: Date;
      }> = [];

      let updatedMembers = 0;
      for (const member of members) {
        const payout = payoutByUser.get(member.userId);
        if (!payout) continue;

        const payoutAmount = payout.payoutAmount;
        const pnlAmount =
          payout.pnlAmount ?? (BigInt(payoutAmount) - BigInt(member.commitAmount)).toString();
        const redeemedAmount = payout.redeemedAmount ?? payoutAmount;

        if (!existingPayoutUsers.has(member.userId) && BigInt(payoutAmount) > 0n) {
          const safeAddress = member.clubWallet?.polymarketSafeAddress;
          if (!safeAddress) {
            throw new Error(`Missing club wallet for user ${member.userId}`);
          }
          const clubWalletId = member.clubWallet?.id;
          ledgerEntries.push({
            safeAddress,
            clubWalletId,
            clubId: round.clubId,
            userId: member.userId,
            predictionRoundId: round.id,
            type: 'PAYOUT',
            amount: payoutAmount,
            asset: payout.asset ?? 'USDC.e',
            txHash: payout.redemptionTxHash ?? null,
            metadata: { source: 'polymarket-payout-backfill' } as Prisma.InputJsonValue,
            createdAt: now,
          });
        }

        const payoutChanged = member.payoutAmount !== payoutAmount;
        const pnlChanged = member.pnlAmount !== pnlAmount;
        const redeemedChanged = member.redeemedAmount !== redeemedAmount;
        if (!payoutChanged && !pnlChanged && !redeemedChanged) continue;

        await tx.predictionRoundMember.update({
          where: { id: member.id },
          data: {
            payoutAmount,
            pnlAmount,
            redeemedAmount,
            redemptionTxHash: payout.redemptionTxHash ?? null,
            redeemedAt: payout.redeemedAt ?? member.redeemedAt ?? now,
            settledAt: member.settledAt ?? now,
          },
        });
        updatedMembers += 1;
      }

      if (ledgerEntries.length > 0) {
        await tx.ledgerEntry.createMany({ data: ledgerEntries });
      }

      return { updatedMembers, createdPayoutEntries: ledgerEntries.length };
    });
  }
}
