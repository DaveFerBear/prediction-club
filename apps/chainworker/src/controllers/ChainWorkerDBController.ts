import { payoutForShares, pendingRepair, type Redemption } from '../worker-state';
import { prisma, Prisma } from '@prediction-club/db';
import { validHash } from './finalized-receipt';
import { requireCommittedSafe, requireExclusivePosition } from './redemption-claims';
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

function matchesPayout(shares: unknown, amount: string, split: boolean) {
  return (
    typeof shares === 'string' &&
    /^[1-9]\d*$/.test(shares) &&
    payoutForShares(BigInt(shares), split).toString() === amount
  );
}

function requireReceiptPosition(
  member: Pick<RoundMember, 'filledShares' | 'orderStatus' | 'redemptionAttempt'> & {
    predictionRound: Pick<PendingRound, 'status' | 'outcome'>;
  },
  safeAddress: string,
  receipt: Redemption
) {
  const { predictionRound: round, filledShares, redemptionAttempt: attempt } = member;
  const split = receipt.split === true;
  // Old estimates can lack an outcome. A live split must have been recorded
  // as such before the worker can post any member's credit.
  const matchesOutcome = split
    ? round.outcome === '50/50' || (round.status === 'SETTLED' && round.outcome === null)
    : round.outcome?.trim() !== '50/50';
  if (
    !matchesOutcome ||
    member.orderStatus === 'RELEASED' ||
    (filledShares !== null && !matchesPayout(filledShares, receipt.payoutAmount, split))
  )
    throw new Error('Redemption does not match the recorded position');

  // The attempt records shares, while the receipt records cash. Two different
  // odd/even share counts can produce the same rounded split payout.
  if (
    attempt !== null &&
    (typeof attempt !== 'object' ||
      Array.isArray(attempt) ||
      attempt.safe !== safeAddress.toLowerCase() ||
      attempt.hash !== receipt.redemptionTxHash ||
      attempt.split !== receipt.split ||
      !matchesPayout(attempt.amount, receipt.payoutAmount, split) ||
      (filledShares !== null && attempt.amount !== filledShares))
  )
    throw new Error('Redemption conflicts with saved position');
}

const pendingOrders: Prisma.PredictionRoundWhereInput = {
  status: 'PENDING',
  // Legacy USDC.e intents predate the cutover. Never replay them.
  ledgerEntries: {
    some: { type: 'COMMIT', asset: 'pUSD' },
    none: { type: 'COMMIT', asset: { not: 'pUSD' } },
  },
};

export class ChainWorkerDBController {
  static readonly listRoundsToResolve = roundQueue({ status: 'COMMITTED' });
  static readonly listRoundsToRedeem = roundQueue({ status: 'RESOLVED' });
  static readonly listRoundsToExecute = roundQueue(pendingOrders);
  static readonly listRoundsToReconcile = roundQueue({
    ...pendingOrders,
    members: {
      some: {
        OR: [
          { orderStatus: { not: null } },
          { orderId: { not: null } },
          { orderDigest: { not: null } },
        ],
      },
    },
  });

  static async hasPriorMatches(roundId: string) {
    return prisma.predictionRoundMember.findFirst({
      where: {
        predictionRoundId: roundId,
        filledShares: null,
        settledAt: null,
        orderId: { not: null },
        predictionRound: { ledgerEntries: { some: { type: 'COMMIT', asset: 'pUSD' } } },
      },
      select: { id: true },
    });
  }

  static async getRoundMembers(
    roundId: string,
    scope: 'positions' | 'execution' = 'positions'
  ): Promise<RoundMember[]> {
    const members = await prisma.predictionRoundMember.findMany({
      // A partial round settles only the members whose orders filled.
      where: {
        predictionRoundId: roundId,
        OR:
          scope === 'execution'
            ? undefined
            : [{ orderStatus: null }, { orderStatus: { not: 'RELEASED' } }],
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
          some: { orderStatus: 'CONFIRMED' },
          every: {
            OR: [
              { orderStatus: 'CONFIRMED', orderId: { not: null }, filledShares: { not: null } },
              { orderStatus: 'RELEASED', commitAmount: '0', settledAt: { not: null } },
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
          orderDigest: true,
          orderStatus: true,
          filledShares: true,
          commitAmount: true,
          settledAt: true,
        },
      });
      const unfilled = new Map<string, string>();
      let matchedStake = 0n;
      for (const member of members) {
        if (member.orderStatus === 'RELEASED' && member.commitAmount === '0') continue;
        if (member.settledAt) throw new Error('Member already settled');
        if (
          status === 'COMMITTED' &&
          member.id !== rejectedId &&
          member.orderId &&
          member.orderStatus === 'CONFIRMED' &&
          member.filledShares !== null
        ) {
          matchedStake += BigInt(member.commitAmount);
        } else if (
          member.orderId === null &&
          member.filledShares === null &&
          (member.id === rejectedId
            ? validHash(member.orderDigest)
            : member.orderDigest === null) &&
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
          userId: { in: reversals.map((entry) => entry.userId) },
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

  // A finalized receipt puts spendable cash in this Safe immediately. Close
  // this member and post that credit together even if another wallet is stuck.
  static async saveRedemption(memberId: string, receipt: Redemption) {
    const hash = receipt.redemptionTxHash.toLowerCase();
    const amount = receipt.payoutAmount;
    if (!validHash(hash) || !/^[1-9]\d*$/.test(amount) || receipt.asset !== 'pUSD')
      throw new Error('Invalid live redemption');

    await prisma.$transaction(async (tx) => {
      const member = await tx.predictionRoundMember.findUniqueOrThrow({
        where: {
          id: memberId,
          settledAt: null,
          predictionRound: { status: 'RESOLVED', settledAt: null },
        },
        include: { predictionRound: true },
      });
      const { userId, predictionRound: round } = member;
      const clubId = round.clubId;
      const wallet = await tx.clubWallet.findUniqueOrThrow({
        where: { userId_clubId: { userId, clubId } },
        select: { id: true, polymarketSafeAddress: true },
      });
      const safeAddress = wallet.polymarketSafeAddress;
      if (!safeAddress) throw new Error('Redemption does not match the recorded position');
      requireReceiptPosition(member, safeAddress, receipt);
      await requireCommittedSafe(tx, round, userId, wallet.id, safeAddress);
      await requireExclusivePosition(tx, round, userId, safeAddress);
      const attempt = member.redemptionAttempt;
      if (
        member.redemptionTxHash !== null &&
        (member.redemptionTxHash.toLowerCase() !== hash || member.redeemedAmount !== amount)
      )
        throw new Error('Redemption conflicts with saved position');

      const duplicate = await tx.predictionRoundMember.findFirst({
        where: { id: { not: memberId }, redemptionTxHash: { equals: hash, mode: 'insensitive' } },
        select: { id: true },
      });
      const prior = await tx.ledgerEntry.findFirst({
        where: {
          type: 'PAYOUT',
          OR: [
            { predictionRoundId: round.id, userId },
            { txHash: { equals: hash, mode: 'insensitive' } },
          ],
        },
        select: { id: true },
      });
      if (duplicate || prior)
        throw new Error('Redemption receipt already assigned to another payout');

      const settledAt = new Date();
      await tx.predictionRoundMember.update({
        where: {
          id: memberId,
          settledAt: null,
          commitAmount: member.commitAmount,
          filledShares: member.filledShares,
          orderStatus: member.orderStatus,
          redemptionTxHash: member.redemptionTxHash,
          redemptionAttempt: { equals: attempt ?? Prisma.DbNull },
          predictionRound: { status: 'RESOLVED', settledAt: null, outcome: round.outcome },
        },
        data: {
          redemptionAttempt: Prisma.DbNull,
          redemptionTxHash: hash,
          redeemedAmount: amount,
          redeemedAt: receipt.redeemedAt,
          payoutAmount: amount,
          pnlAmount: (BigInt(amount) - BigInt(member.commitAmount)).toString(),
          redemptionError: null,
          settledAt,
        },
      });
      await tx.ledgerEntry.create({
        data: {
          id: 'redemption:' + hash,
          userId,
          clubId,
          safeAddress,
          clubWalletId: wallet.id,
          predictionRoundId: round.id,
          type: 'PAYOUT',
          amount,
          asset: 'pUSD',
          txHash: hash,
          metadata: { source: 'polymarket-redemption', settledStake: member.commitAmount },
          createdAt: settledAt,
        },
      });
    });
  }

  // Keep the previous ledger, P&L and settlement timestamps intact until all
  // wallets have verified receipts and the replacement transaction can commit.
  static async saveRepairRedemption(memberId: string, receipt: Redemption) {
    if (
      !validHash(receipt.redemptionTxHash) ||
      !/^[1-9]\d*$/.test(receipt.payoutAmount) ||
      receipt.asset !== 'pUSD'
    )
      throw new Error('Invalid historical redemption');
    const member = await prisma.predictionRoundMember.findUniqueOrThrow({
      where: { id: memberId, predictionRound: { status: 'SETTLED' } },
      select: {
        userId: true,
        orderStatus: true,
        filledShares: true,
        redemptionAttempt: true,
        predictionRound: { select: { clubId: true, status: true, outcome: true } },
      },
    });
    const wallet = await prisma.clubWallet.findUniqueOrThrow({
      where: { userId_clubId: { userId: member.userId, clubId: member.predictionRound.clubId } },
      select: { polymarketSafeAddress: true },
    });
    if (!wallet.polymarketSafeAddress) throw new Error('Historical payout has no wallet');
    requireReceiptPosition(member, wallet.polymarketSafeAddress, receipt);
    await prisma.predictionRoundMember.update({
      where: {
        id: memberId,
        predictionRound: { status: 'SETTLED', outcome: member.predictionRound.outcome },
        orderStatus: member.orderStatus,
        filledShares: member.filledShares,
        redemptionAttempt: { equals: member.redemptionAttempt ?? Prisma.DbNull },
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
    if (!validHash(order.orderId)) throw new Error('Order confirmation missing an ID');
    return prisma.predictionRoundMember.update({
      select: roundMemberSelect,
      where: {
        id: memberId,
        orderId: null,
        orderStatus: 'SUBMITTING',
        orderDigest: order.orderId.toLowerCase(),
        settledAt: null,
        predictionRound: { status: 'PENDING', settledAt: null },
      },
      data: {
        orderId: order.orderId,
        orderStatus: order.orderStatus?.toLowerCase() === 'matched' ? 'matched' : 'delayed',
        orderTradeIds: order.orderTradeIds ?? [],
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
    const replacing = options.replaceExistingPayouts ?? false;
    const byUser = new Map(payouts.map((p) => [p.userId, p]));
    if (!members.length || byUser.size !== members.length || payouts.length !== members.length)
      throw new Error('Incomplete round settlement');

    const hashes = payouts.flatMap((p) =>
      p.redemptionTxHash ? [p.redemptionTxHash.toLowerCase()] : []
    );
    if (new Set(hashes).size !== hashes.length)
      throw new Error('Redemption receipt already assigned to another payout');
    const paying = hashes.length > 0;
    const split = resolution.split === true;
    const outcome = resolution.outcome?.trim().toLowerCase();
    if (
      !outcome ||
      (split ? resolution.outcome !== '50/50' : outcome === '50/50') ||
      payouts.some((p) => (p.split === true) !== split) ||
      paying !== (split || outcome === round.targetOutcome.trim().toLowerCase()) ||
      (split
        ? round.outcome !== '50/50' && !(replacing && round.outcome === null)
        : round.outcome && round.outcome.trim().toLowerCase() !== outcome)
    )
      throw new Error('Settlement conflicts with resolved outcome');
    if ((paying && hashes.length !== members.length) || (!paying && replacing))
      throw new Error('Inconsistent round receipts');

    await prisma.$transaction(async (tx) => {
      const now = new Date();
      // Serialize with any other finalizer. Use fresh member state since the
      // caller's snapshot predates the per-wallet credits from this poll.
      const current = await tx.predictionRound.update({
        where: {
          id: round.id,
          status: replacing ? 'SETTLED' : 'RESOLVED',
          settledAt: replacing ? round.settledAt : null,
          conditionId: round.conditionId,
          targetTokenId: round.targetTokenId,
          targetOutcome: round.targetOutcome,
          outcome: round.outcome,
        },
        data: {
          status: 'SETTLED',
          outcome: resolution.outcome,
          resolvedAt: resolution.resolvedAt ?? round.resolvedAt ?? now,
          settledAt: round.settledAt ?? now,
          redemptionError: null,
        },
        select: {
          members: {
            where: { OR: [{ orderStatus: null }, { orderStatus: { not: 'RELEASED' } }] },
          },
          ledgerEntries: { where: { type: 'PAYOUT' } },
        },
      });
      await requireNoPendingRedemptions(tx, round.id);
      if (current.members.length !== members.length)
        throw new Error('Settlement membership changed');

      if (replacing) {
        // Replace estimates only. A transfer hash identifies an actual credit
        // and must never be deleted as part of historical reconciliation.
        if (current.ledgerEntries.some((e) => e.txHash != null || !byUser.has(e.userId)))
          throw new Error('Historical credit has receipt evidence, review required');
        const duplicate = await tx.predictionRoundMember.findFirst({
          where: {
            predictionRoundId: { not: round.id },
            redemptionTxHash: { in: hashes, mode: 'insensitive' },
          },
          select: { id: true },
        });
        const prior = await tx.ledgerEntry.findFirst({
          where: { type: 'PAYOUT', txHash: { in: hashes, mode: 'insensitive' } },
          select: { id: true },
        });
        if (duplicate || prior)
          throw new Error('Redemption receipt already assigned to another payout');
        await tx.ledgerEntry.deleteMany({
          where: { id: { in: current.ledgerEntries.map((e) => e.id) }, txHash: null },
        });
      } else if (current.ledgerEntries.length !== hashes.length) {
        throw new Error('Expected one payout per verified receipt');
      }

      for (const member of current.members) {
        const payout = byUser.get(member.userId);
        if (!payout) throw new Error('Missing member payout');
        const pnlAmount = (BigInt(payout.payoutAmount) - BigInt(member.commitAmount)).toString();
        if (!paying) {
          if (payout.payoutAmount !== '0') throw new Error('Missing payout receipt');
          await tx.predictionRoundMember.update({
            where: {
              id: member.id,
              settledAt: null,
              redemptionTxHash: null,
              redeemedAt: null,
              redeemedAmount: '0',
              redemptionAttempt: { equals: Prisma.DbNull },
            },
            data: {
              payoutAmount: '0',
              pnlAmount,
              redeemedAt: now,
              settledAt: now,
              redemptionError: null,
            },
          });
          continue;
        }

        const hash = payout.redemptionTxHash?.toLowerCase();
        if (
          !validHash(hash) ||
          member.redemptionTxHash?.toLowerCase() !== hash ||
          (member.filledShares !== null &&
            !matchesPayout(member.filledShares, payout.payoutAmount, split)) ||
          payout.asset !== 'pUSD' ||
          !member.redeemedAt ||
          member.redeemedAmount !== payout.payoutAmount ||
          BigInt(member.redeemedAmount) <= 0n
        )
          throw new Error('Missing verified redemption');

        if (!replacing) {
          const entry = current.ledgerEntries.find((e) => e.userId === member.userId);
          if (
            !member.settledAt ||
            member.pnlAmount !== pnlAmount ||
            member.payoutAmount !== payout.payoutAmount ||
            entry?.txHash?.toLowerCase() !== hash ||
            entry.amount !== member.payoutAmount ||
            entry.asset !== 'pUSD'
          )
            throw new Error('Recorded payout does not match settled member');
          continue;
        }

        const wallet = members.find((m) => m.id === member.id)?.clubWallet;
        const safeAddress = wallet?.polymarketSafeAddress;
        if (!wallet || !safeAddress) throw new Error('Historical payout has no wallet');
        await requireCommittedSafe(tx, round, member.userId, wallet.id, safeAddress);
        await requireExclusivePosition(tx, round, member.userId, safeAddress);
        await tx.predictionRoundMember.update({
          where: {
            id: member.id,
            redemptionAttempt: { equals: Prisma.DbNull },
            redemptionError: pendingRepair,
            redemptionTxHash: member.redemptionTxHash,
            redeemedAmount: payout.payoutAmount,
          },
          data: {
            payoutAmount: payout.payoutAmount,
            pnlAmount,
            redemptionError: null,
            settledAt: member.settledAt ?? now,
          },
        });
        await tx.ledgerEntry.create({
          data: {
            id: 'redemption:' + hash,
            userId: member.userId,
            clubId: round.clubId,
            predictionRoundId: round.id,
            clubWalletId: wallet.id,
            safeAddress,
            type: 'PAYOUT',
            amount: payout.payoutAmount,
            asset: 'pUSD',
            txHash: hash,
            metadata: { source: options.payoutSource ?? 'polymarket-redemption-repair' },
            createdAt: now,
          },
        });
      }
    });
  }
}
