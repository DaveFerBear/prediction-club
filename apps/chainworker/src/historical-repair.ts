import { ChainWorkerDBController as db } from './controllers/ChainWorkerDBController';
import { PolymarketController as market } from './controllers/PolymarketController';
import type { PendingRound } from './types/chainworker-db';
import { pendingRepair, redeemMembers, savedRedemption } from './worker-state';

export async function repairHistoricalRound(round: PendingRound, dryRun = true) {
  if (round.status !== 'SETTLED' && round.status !== 'RESOLVED') {
    throw new Error('Cannot repair an unresolved round');
  }
  if (round.status === 'RESOLVED' && round.settledAt) {
    return { status: 'skipped', reason: 'Legacy settlement already recorded' } as const;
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
  // A confirmed redemption consumes the position. Require a positive balance
  // only for wallets without a checkpoint, before submitting any new transaction.
  const positions = await Promise.all(
    members.map(async (member) => {
      const saved = savedRedemption(member, mode);
      if (saved) return { userId: member.userId, txHash: saved.redemptionTxHash };
      if (member.redemptionAttempt != null) return { userId: member.userId, pendingRelay: true };
      const balance = await market.getWinningPositionBalance({ round, member });
      return { userId: member.userId, balance: balance.toString() };
    })
  );
  if (positions.some((p) => p.balance !== undefined && BigInt(p.balance) <= 0n)) {
    return { status: 'skipped', reason: 'Missing redeemable balance', positions } as const;
  }
  if (dryRun) return { status: 'eligible', positions } as const;

  const payouts = await redeemMembers(
    members,
    (member) => market.redeemWinningPosition({ round, member, resolution }),
    historical ? db.saveRepairRedemption : db.saveRedemption,
    mode
  );
  await db.settleRound(round, members, payouts, resolution, {
    replaceExistingPayouts: historical,
    payoutSource: 'polymarket-redemption-repair',
  });
  return { status: 'repaired', payouts } as const;
}
