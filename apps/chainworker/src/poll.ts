import { prisma } from '@prediction-club/db';
import { orderScope, StaleScheduledOrder } from './controllers/scheduled-order';
import { failureSummary, redeemMembers } from './worker-state';
import { ChainWorkerDBController as db } from './controllers/ChainWorkerDBController';
import { PolymarketController as market } from './controllers/PolymarketController';
import { claimOrder, recordTrade } from './controllers/order-accounting';
import { cancellationReason } from './controllers/ctf-order';
import { assertWorkerCanBuy, OrderEligibilityError } from './controllers/order-eligibility';
import type { PendingRound, RoundMember } from './types/chainworker-db';

async function observeOrder(round: PendingRound, member: RoundMember) {
  if (!member.orderDigest && !member.orderId) {
    throw new Error('Unconfirmed submission, review the order before retrying');
  }
  const outcome = await market.readOrderOutcome(round, member);
  if (!outcome) return 'waiting';
  await recordTrade(round, member, outcome);
  return outcome.status;
}

async function executeRound(round: PendingRound, allowNew: boolean) {
  if (!round.targetTokenId) throw new Error('Missing target token');
  const members = await db.getRoundMembers(round.id, 'execution');
  if (!members.length) throw new Error('Empty pending round');
  const pending: RoundMember[] = [];
  let hasFill = false;
  let failed = false;
  for (const member of members) {
    // A previous poll may have died after reversing the failed trade but
    // before cancelling the remaining unsubmitted reservations.
    if (member.orderStatus === 'RELEASED') {
      failed = true;
      continue;
    }
    if (!member.orderId && !member.orderDigest && member.orderStatus === null) {
      pending.push(member);
      continue;
    }
    if (member.orderStatus === 'CONFIRMED' && member.filledShares) {
      hasFill = true;
      continue;
    }
    const state = await observeOrder(round, member);
    if (state === 'waiting') return;
    if (state === 'failed') failed = true;
    else hasFill = true;
  }

  const release = async (reason: string, rejectedId?: string) => {
    if (hasFill) await db.commitPartialRound(round.id, reason, rejectedId);
    else await db.cancelRoundAndRevertCommits(round.id, reason, rejectedId);
    console.warn(`[chainworker] Round ${round.id} unfilled commitments released: ${reason}`);
  };
  // Settlement-only recovery never signs a new BUY. A terminally failed order
  // has already been reversed, including cancellation if it was the last one.
  if (!hasFill && !pending.length) return;
  if (pending.length && (failed || !allowNew))
    return release(failed ? 'Trade failed' : 'Orders paused');
  if (pending.some((m) => market.missingMemberFields(m).length > 0)) {
    return release('Missing execution prerequisites');
  }
  for (const [i, member] of pending.entries()) {
    if (round.marketEndAt && round.marketEndAt.getTime() <= Date.now()) {
      return release('Market expired before submission');
    }
    let submitted = false;
    let saved: RoundMember;
    try {
      const scope = await orderScope(prisma, round, member);
      const order = await market.placeMarketOrder({
        ...scope,
        tokenId: round.targetTokenId,
        conditionId: round.conditionId,
        targetOutcome: round.targetOutcome,
        beforeSubmit: async (digest) => {
          await claimOrder(round, member, digest, scope);
          submitted = true;
        },
        commitAmount: member.commitAmount,
        member,
      });
      saved = { ...(await db.updateMemberOrder(member.id, order)), clubWallet: member.clubWallet };
    } catch (error) {
      if (!submitted && error instanceof StaleScheduledOrder) return release(error.message);
      const reason = cancellationReason(error, [member], submitted);
      if (!reason) throw error;
      return release(reason, submitted ? member.id : undefined);
    }
    const state = await observeOrder(round, saved);
    if (state === 'waiting') return;
    if (state === 'failed') {
      if (i + 1 < pending.length) return release('Trade failed');
      if (!hasFill) return;
      break;
    }
    hasFill = true;
  }
  await db.markRoundCommitted(round.id);
  console.log(`[chainworker] Round ${round.id} committed.`);
}

// Upgrade in-flight pUSD matches from earlier releases without placing any
// orders. Do not reinterpret legacy USDC.e settlements as CLOB V2 trades.
async function reconcilePriorMatches(round: PendingRound) {
  if (!(await db.hasPriorMatches(round.id))) return true;
  for (const member of await db.getRoundMembers(round.id)) {
    if (member.filledShares || member.settledAt || !member.orderId) continue;
    if ((await observeOrder(round, member)) !== 'confirmed') return false;
  }
  return true;
}

export async function runOnce(
  mode: 'full' | 'settlement-only',
  batchSize: number,
  shutdownState = { requested: false }
) {
  let failures = 0;
  let allowNew = false;
  if (mode === 'full') {
    try {
      await assertWorkerCanBuy();
      allowNew = true;
    } catch (error) {
      failures++;
      console.error('[chainworker] Skipping new orders:', failureSummary(error));
    }
  }
  const executionRounds = await (allowNew ? db.listRoundsToExecute : db.listRoundsToReconcile)(
    batchSize
  );
  for (const round of executionRounds) {
    if (shutdownState.requested) break;
    try {
      await executeRound(round, allowNew);
    } catch (error) {
      failures++;
      console.error(`[chainworker] Round ${round.id} execution failed:`, failureSummary(error));
      if (error instanceof OrderEligibilityError) break;
    }
  }

  const roundsToResolve = await db.listRoundsToResolve(batchSize);
  for (const round of roundsToResolve) {
    if (shutdownState.requested) break;
    try {
      if (!(await reconcilePriorMatches(round))) continue;
      const resolution = await market.fetchMarketResolution(round.conditionId);

      if (!resolution.isResolved) {
        console.log(`[chainworker] Round ${round.id} unresolved for ${round.conditionId}`);
        continue;
      }

      const resolvedOutcome = resolution.outcome;
      if (!resolvedOutcome) {
        failures++;
        console.warn(
          `[chainworker] Round ${round.id} resolved without outcome for ${round.conditionId}; skipping settlement until outcome is available.`
        );
        continue;
      }

      await db.markRoundResolved(round.id, {
        outcome: resolvedOutcome,
        resolvedAt: resolution.resolvedAt ?? round.resolvedAt,
      });
      console.log(`[chainworker] Round ${round.id} resolved.`);
    } catch (error) {
      failures++;
      console.error(`[chainworker] Round ${round.id} failed to resolve:`, failureSummary(error));
    }
  }

  const roundsToRedeem = await db.listRoundsToRedeem(batchSize);

  for (const round of roundsToRedeem) {
    if (shutdownState.requested) break;
    try {
      if (!(await reconcilePriorMatches(round))) continue;
      const resolution = await market.fetchMarketResolutionDetails(round.conditionId);
      if (!resolution.isResolved) {
        console.log(`[chainworker] Round ${round.id} unresolved for ${round.conditionId}`);
        continue;
      }

      const resolvedOutcome = resolution.outcome;
      if (!resolvedOutcome) {
        failures++;
        console.warn(
          `[chainworker] Round ${round.id} resolved without outcome for ${round.conditionId}; skipping redemption until outcome is available.`
        );
        continue;
      }

      const members = await db.getRoundMembers(round.id);
      if (members.length === 0) {
        failures++;
        console.log(`[chainworker] Round ${round.id} has no members to settle.`);
        continue;
      }

      if (!market.isWinningResolution(round, resolution)) {
        if (
          members.some(
            (member) =>
              member.redemptionAttempt != null || member.redemptionTxHash || member.redeemedAt
          )
        ) {
          throw new Error('Zero payout conflicts with saved redemption');
        }
        const payouts = members.map((member) => ({
          userId: member.userId,
          payoutAmount: '0',
          redeemedAmount: '0',
          pnlAmount: (0n - BigInt(member.commitAmount)).toString(),
        }));
        await db.settleRound(
          round,
          members,
          payouts,
          {
            outcome: resolvedOutcome,
            resolvedAt: resolution.resolvedAt ?? round.resolvedAt,
          },
          { payoutSource: 'polymarket-zero-payout' }
        );
        console.log(`[chainworker] Round ${round.id} settled with zero payout.`);
        continue;
      }

      const payouts = await redeemMembers(
        members,
        (member) => market.redeemWinningPosition({ round, member, resolution }),
        db.saveRedemption,
        'live',
        (member, receipt) => market.verifySavedRedemption({ round, member, resolution, receipt }),
        resolution.split
      );

      await db.settleRound(
        round,
        members,
        payouts,
        {
          outcome: resolvedOutcome,
          split: resolution.split,
          resolvedAt: resolution.resolvedAt ?? round.resolvedAt,
        },
        { payoutSource: 'polymarket-redemption' }
      );

      console.log(`[chainworker] Round ${round.id} settled.`);
    } catch (error) {
      failures++;
      const message = failureSummary(error);
      await db.markRoundRedemptionError(round.id, message);
      console.error(`[chainworker] Round ${round.id} failed to settle:`, message);
    }
  }
  return failures;
}
