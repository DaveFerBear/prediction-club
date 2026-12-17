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

async function requireNoPendingRedemptions(tx: Prisma.TransactionClient, roundId: string) {
  const pending = await tx.predictionRoundMember.findFirst({
    where: { predictionRoundId: roundId, redemptionAttempt: { not: Prisma.DbNull } },
    select: { id: true },
  });
  if (pending) throw new Error('Unreconciled redemption, cannot settle round');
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
      // A partial round settles only the members whose orders filled.
      where: {
        predictionRoundId: roundId,
        OR: [{ orderStatus: null }, { orderStatus: { not: 'RELEASED' } }],
      },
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
      where: {
        id: roundId,
        status: 'PENDING',
        settledAt: null,
        members: {
          some: {},
          none: {
            OR: [
              { orderId: null },
              { orderStatus: null },
              { orderStatus: { not: 'matched', mode: 'insensitive' } },
            ],
          },
        },
      },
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

  static cancelRoundAndRevertCommits(roundId: string, reason: string, rejectedId?: string) {
    return this.closeOrders(roundId, 'CANCELLED', reason, rejectedId);
  }

  static commitPartialRound(roundId: string, reason: string, rejectedId?: string) {
    return this.closeOrders(roundId, 'COMMITTED', reason, rejectedId);
  }

  // claimOrder locks this same row before a POST. Re-read every order under
  // that lock: never release a submitted BUY unless this attempt got a
  // definitive FOK rejection. Matched members keep their stake and settle.
  private static async closeOrders(
    roundId: string,
    status: 'CANCELLED' | 'COMMITTED',
    reason: string,
    rejectedId?: string
  ) {
    await prisma.$transaction(async (tx) => {
      const { clubId } = await tx.predictionRound.update({
        where: { id: roundId, status: 'PENDING', settledAt: null },
        data: { status },
        select: { clubId: true },
      });
      const members = await tx.predictionRoundMember.findMany({
        where: { predictionRoundId: roundId },
        select: {
          id: true,
          userId: true,
          orderId: true,
          orderStatus: true,
          commitAmount: true,
          settledAt: true,
        },
      });
      const unfilled = new Map<string, string>();
      let matchedStake = 0n;
      for (const member of members) {
        if (member.settledAt) throw new Error('Member already settled');
        if (
          status === 'COMMITTED' &&
          member.id !== rejectedId &&
          member.orderId &&
          member.orderStatus?.toLowerCase() === 'matched'
        ) {
          matchedStake += BigInt(member.commitAmount);
        } else if (
          member.orderId === null &&
          member.orderStatus === (member.id === rejectedId ? 'SUBMITTING' : null)
        ) {
          unfilled.set(member.userId, member.commitAmount);
        } else {
          throw new Error('Cannot reverse a round with an outstanding submission');
        }
      }
      if (!unfilled.size || (rejectedId && !members.some((m) => m.id === rejectedId))) {
        throw new Error('No matching unfilled order');
      }

      const commits = await tx.ledgerEntry.findMany({
        where: {
          predictionRoundId: roundId,
          clubId,
          type: 'COMMIT',
          userId: { in: [...unfilled.keys()] },
        },
        select: {
          id: true,
          safeAddress: true,
          clubWalletId: true,
          userId: true,
          asset: true,
          amount: true,
        },
      });
      const reversals = commits.map(({ id, amount, ...entry }) => {
        const stake = unfilled.get(entry.userId);
        if (
          !stake ||
          entry.asset !== 'pUSD' ||
          BigInt(amount) >= 0n ||
          -BigInt(amount) !== BigInt(stake)
        ) {
          throw new Error('Commit does not match unfilled order');
        }
        unfilled.delete(entry.userId);
        return {
          ...entry,
          id: 'reversal:' + id,
          clubId,
          predictionRoundId: roundId,
          type: 'ADJUSTMENT' as const,
          amount: stake,
          metadata: { source: 'prediction-round-cancelled-reversal', reason, commitId: id },
        };
      });
      if (unfilled.size) throw new Error('Missing commitment for unfilled order');
      const prior = await tx.ledgerEntry.findFirst({
        where: {
          predictionRoundId: roundId,
          type: 'ADJUSTMENT',
          metadata: { path: ['source'], equals: 'prediction-round-cancelled-reversal' },
        },
        select: { id: true },
      });
      if (prior) throw new Error('Reservation already reversed, review required');
      await tx.ledgerEntry.createMany({ data: reversals });

      if (status === 'COMMITTED') {
        if (matchedStake <= 0n) throw new Error('No confirmed stake to settle');
        await tx.predictionRound.update({
          where: { id: roundId },
          data: { stakeTotal: matchedStake.toString() },
        });
        await tx.predictionRoundMember.updateMany({
          where: { predictionRoundId: roundId, orderId: null },
          data: { orderStatus: 'RELEASED', commitAmount: '0', settledAt: new Date() },
        });
      } else if (rejectedId) {
        await tx.predictionRoundMember.update({
          where: { id: rejectedId },
          data: { orderStatus: 'REJECTED' },
        });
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
        where: { id: member.predictionRoundId, status: 'PENDING', settledAt: null },
        data: { updatedAt: new Date() },
      });
      await tx.predictionRoundMember.update({
        where: { id: memberId, orderStatus: null, orderId: null, settledAt: null },
        data: { orderStatus: 'SUBMITTING' },
      });
    });
  }

  static async saveRedemption(memberId: string, receipt: Redemption) {
    await prisma.predictionRoundMember.update({
      where: {
        id: memberId,
        redemptionTxHash: null,
        settledAt: null,
        predictionRound: { status: 'RESOLVED', settledAt: null },
      },
      data: {
        redemptionAttempt: Prisma.DbNull,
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
        redemptionAttempt: Prisma.DbNull,
        redemptionTxHash: receipt.redemptionTxHash,
        redeemedAmount: receipt.payoutAmount,
        redeemedAt: receipt.redeemedAt,
        redemptionError: pendingRepair,
      },
    });
  }

  static async updateMemberOrder(memberId: string, order: MemberOrder) {
    if (!order.orderId) throw new Error('Order confirmation missing an ID');
    await prisma.predictionRoundMember.update({
      where: {
        id: memberId,
        orderId: null,
        orderStatus: 'SUBMITTING',
        settledAt: null,
        predictionRound: { status: 'PENDING', settledAt: null },
      },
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

  static async confirmDelayedOrder(member: RoundMember, order: MemberOrder) {
    if (!member.orderId || member.orderId !== order.orderId)
      throw new Error('Delayed order ID mismatch');
    await prisma.predictionRoundMember.update({
      where: {
        id: member.id,
        orderId: member.orderId,
        orderStatus: member.orderStatus,
        settledAt: null,
        predictionRound: { status: 'PENDING', settledAt: null },
      },
      data: {
        orderStatus: 'matched',
        orderPrice: order.orderPrice,
        orderSizeMatched: order.orderSizeMatched,
        orderSize: order.orderSize,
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

      await requireNoPendingRedemptions(tx, round.id);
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
            redemptionAttempt: { equals: Prisma.DbNull },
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
      await requireNoPendingRedemptions(tx, round.id);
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
          where: { id: member.id, redemptionAttempt: { equals: Prisma.DbNull } },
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
