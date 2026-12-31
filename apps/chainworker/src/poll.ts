import { failureSummary, redeemMembers } from './worker-state';
import { ChainWorkerDBController as db } from './controllers/ChainWorkerDBController';
import { PolymarketController as market } from './controllers/PolymarketController';
import { cancellationReason } from './controllers/ctf-order';
import { listEligibleRounds, OrderEligibilityError } from './controllers/order-eligibility';
import type { PendingRound, RoundMember } from './types/chainworker-db';

// Only a positive, authenticated match can unblock a delayed POST. A missing
// response, absent order ID, or negative result is never permission to retry.
async function reconcileOrder(round: PendingRound, member: RoundMember) {
  const id = member.orderId;
  if (!id || !/^0x[0-9a-fA-F]{64}$/.test(id)) {
    throw new Error('Unconfirmed submission, review the order before retrying');
  }
  const safe = market.getFunderAddress(member);
  const client = market.buildClient({
    signer: market.buildTurnkeySigner(member),
    creds: market.getStoredPolymarketCreds(member),
    funderAddress: safe,
  });
  const order = await client.getOrder(id);
  if (
    order?.id !== id ||
    order.status?.toLowerCase() !== 'matched' ||
    order.side !== 'BUY' ||
    order.order_type !== 'FOK' ||
    order.maker_address?.toLowerCase() !== safe.toLowerCase() ||
    order.asset_id !== round.targetTokenId ||
    order.market?.toLowerCase() !== round.conditionId.toLowerCase() ||
    !/^\d+(?:\.\d+)?$/.test(order.size_matched) ||
    !/[1-9]/.test(order.size_matched)
  ) {
    throw new Error('CLOB did not confirm this Safe and order as matched');
  }
  await db.confirmDelayedOrder(member, {
    orderId: id,
    orderSize: order.original_size,
    orderSizeMatched: order.size_matched,
    orderPrice: order.price,
  });
}

async function executeRound(round: PendingRound) {
  if (!round.targetTokenId) throw new Error('Missing target token');
  const members = await db.getRoundMembers(round.id);
  if (!members.length) throw new Error('Empty pending round');
  for (const member of members) {
    if (!member.orderId && member.orderStatus === null) continue;
    if (member.orderId && member.orderStatus?.toLowerCase() === 'matched') continue;
    await reconcileOrder(round, member);
  }

  const pending = members.filter((m) => !m.orderId);
  let hasFill = pending.length !== members.length;
  const release = async (reason: string, rejectedId?: string) => {
    if (hasFill) await db.commitPartialRound(round.id, reason, rejectedId);
    else await db.cancelRoundAndRevertCommits(round.id, reason, rejectedId);
    console.warn(`[chainworker] Round ${round.id} unfilled commitments released: ${reason}`);
  };

  if (pending.some((m) => market.missingMemberFields(m).length > 0)) {
    return release('Missing execution prerequisites');
  }
  for (const member of pending) {
    if (round.marketEndAt && round.marketEndAt.getTime() <= Date.now()) {
      return release('Market expired before submission');
    }
    let submitted = false;
    try {
      const order = await market.placeMarketOrder({
        tokenId: round.targetTokenId,
        conditionId: round.conditionId,
        targetOutcome: round.targetOutcome,
        beforeSubmit: async () => {
          await db.claimOrder(member.id);
          submitted = true;
        },
        commitAmount: member.commitAmount,
        member,
      });
      await db.updateMemberOrder(member.id, order);
      if (!order.orderId || order.orderStatus?.toLowerCase() !== 'matched') {
        throw new Error('CLOB did not confirm a matched order, awaiting reconciliation');
      }
      hasFill = true;
    } catch (error) {
      const reason = cancellationReason(error, [member], submitted);
      if (!reason) throw error;
      return release(reason, submitted ? member.id : undefined);
    }
  }
  await db.markRoundCommitted(round.id);
  console.log(`[chainworker] Round ${round.id} committed.`);
}

export async function runOnce(
  mode: 'full' | 'settlement-only',
  batchSize: number,
  shutdownState = { requested: false }
) {
  let failures = 0;
  const executionRounds = await listEligibleRounds(mode, () =>
    db.listRoundsToExecute(batchSize)
  ).catch((error: unknown) => {
    failures++;
    console.error('[chainworker] Skipping new orders:', failureSummary(error));
    return [];
  });
  for (const round of executionRounds) {
    if (shutdownState.requested) break;
    try {
      // This legacy executor cannot enforce the agent-only scope or fee reserve.
      // Leave these rounds pending for a Predictor-aware worker.
      if (round.id.startsWith('predictor:'))
        throw new Error('Predictor reservations require a guarded Chainworker');
      await executeRound(round);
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
        db.saveRedemption
      );

      await db.settleRound(
        round,
        members,
        payouts,
        {
          outcome: resolvedOutcome,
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
