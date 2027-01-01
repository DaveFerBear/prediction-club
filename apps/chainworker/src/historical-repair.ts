import { prisma } from '@prediction-club/db';
import { ChainWorkerDBController as db } from './controllers/ChainWorkerDBController';
import { PolymarketController as market } from './controllers/PolymarketController';
import { requireExclusivePosition } from './controllers/redemption-claims';
import type { PendingRound } from './types/chainworker-db';
import { pendingRepair, redeemMembers, savedRedemption } from './worker-state';

export async function repairHistoricalRound(round: PendingRound, dryRun = true) {
  if (round.status !== 'SETTLED' && round.status !== 'RESOLVED') {
    throw new Error('Cannot repair an unresolved round');
  }
  if (round.status === 'RESOLVED' && round.settledAt) {
    return { status: 'skipped', reason: 'Legacy settlement already recorded' } as const;
  }
  if (round.status === 'RESOLVED' && (await db.hasPriorMatches(round.id))) {
    return {
      status: 'skipped',
      reason: 'Outstanding purchases require worker reconciliation',
    } as const;
  }
  const resolution = await market.fetchMarketResolutionDetails(round.conditionId);
  if (
    !resolution.isResolved ||
    !resolution.outcome ||
    !market.isWinningResolution(round, resolution)
  ) {
    return { status: 'skipped', reason: 'No confirmed win' } as const;
  }
  const members = await db.getRoundMembers(round.id);
  if (members.length === 0) return { status: 'skipped', reason: 'Empty round' } as const;

  const historical = round.status === 'SETTLED';
  if (
    historical &&
    members.some((m) => m.redemptionTxHash && m.redemptionError !== pendingRepair)
  ) {
    return { status: 'skipped', reason: 'Previously recorded redemption' } as const;
  }
  const mode = historical ? 'historical' : 'live';
  // A live execution must keep making progress for other wallets. Each live
  // redemption checks its own balance and exclusivity before signing.
  if (historical || dryRun) {
    // A single adapter call consumes all shares for this Safe and condition.
    // Reject ambiguous estimates both in the preview and before any wallet signs.
    for (const member of members) {
      await requireExclusivePosition(prisma, round, member.userId, market.getFunderAddress(member));
    }
    if (
      historical &&
      (await prisma.ledgerEntry.findFirst({
        where: { predictionRoundId: round.id, type: 'PAYOUT', txHash: { not: null } },
        select: { id: true },
      }))
    )
      return {
        status: 'skipped',
        reason: 'Existing payout receipt requires reconciliation',
      } as const;
    // A confirmed redemption consumes the position. Require a positive balance
    // only for wallets without a checkpoint, before submitting any new transaction.
    const positions = await Promise.all(
      members.map(async (member) => {
        const saved = savedRedemption(member, mode);
        if (saved) return { userId: member.userId, txHash: saved.redemptionTxHash };
        if (member.redemptionAttempt != null) return { userId: member.userId, pendingRelay: true };
        const balance = await market.getWinningPositionBalance({ round, member, resolution });
        if (
          balance > 0n &&
          member.filledShares != null &&
          member.filledShares !== balance.toString()
        )
          throw new Error('Safe position conflicts with confirmed shares');
        return { userId: member.userId, balance: balance.toString() };
      })
    );
    if (positions.some((p) => p.balance !== undefined && BigInt(p.balance) <= 0n)) {
      return { status: 'skipped', reason: 'Missing redeemable balance', positions } as const;
    }
    if (dryRun) return { status: 'eligible', positions } as const;
  }

  const payouts = await redeemMembers(
    members,
    (member) => market.redeemWinningPosition({ round, member, resolution }),
    historical ? db.saveRepairRedemption : db.saveRedemption,
    mode,
    (member, receipt) => market.verifySavedRedemption({ round, member, resolution, receipt }),
    resolution.split
  );
  await db.settleRound(round, members, payouts, resolution, {
    replaceExistingPayouts: historical,
    payoutSource: 'polymarket-redemption-repair',
  });
  return { status: 'repaired', payouts } as const;
}
