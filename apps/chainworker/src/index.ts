import path from 'path';
import {
  installWorkerLogging,
  failureSummary,
  recordHeartbeat,
  redeemMembers,
  workerMode,
} from './worker-state';
import { config as loadEnv } from 'dotenv';
import type { PrismaClient } from '@prediction-club/db';
import { cancellationReason } from './controllers/ctf-order';
import { listEligibleRounds, OrderEligibilityError } from './controllers/order-eligibility';

const localEnvPath = path.resolve(process.cwd(), '.env');
const rootEnvPath = path.resolve(process.cwd(), '../../.env');
const webEnvPath = path.resolve(process.cwd(), '../web/.env');
loadEnv({ path: localEnvPath });
loadEnv({ path: rootEnvPath });
loadEnv({ path: webEnvPath });

const requiredEnvVars = [
  'DATABASE_URL',
  'TURNKEY_API_PUBLIC_KEY',
  'TURNKEY_API_PRIVATE_KEY',
  'POLY_BUILDER_API_KEY',
  'POLY_BUILDER_SECRET',
  'POLY_BUILDER_PASSPHRASE',
  'POLYMARKET_RELAYER_URL',
] as const;

function assertCriticalEnv() {
  const missing = requiredEnvVars.filter((name) => {
    const value = process.env[name];
    return !value || value.trim().length === 0;
  });

  if (missing.length > 0) {
    throw new Error(
      `[chainworker] Missing required env vars: ${missing.join(
        ', '
      )}. Set them in apps/chainworker/.env (or the root .env) and restart.`
    );
  }
}

assertCriticalEnv();
installWorkerLogging();

function readPositiveNumber(name: string, fallback: number) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    console.warn(`[chainworker] Invalid ${name}="${raw}". Using ${fallback}.`);
    return fallback;
  }
  return value;
}

const mode = workerMode(process.env.CHAINWORKER_MODE);
const pollIntervalMs = readPositiveNumber('CHAINWORKER_POLL_INTERVAL_MS', 30_000);
const batchSize = readPositiveNumber('CHAINWORKER_BATCH_SIZE', 25);

let prisma: PrismaClient;
let ChainWorkerDBController: (typeof import('./controllers/ChainWorkerDBController'))['ChainWorkerDBController'];
let PolymarketController: (typeof import('./controllers/PolymarketController'))['PolymarketController'];

async function initDeps() {
  const db = await import('@prediction-club/db');
  prisma = db.prisma;
  ({ ChainWorkerDBController } = await import('./controllers/ChainWorkerDBController'));
  ({ PolymarketController } = await import('./controllers/PolymarketController'));
}

const shutdownState = { requested: false };

function requestShutdown(signal: string) {
  if (shutdownState.requested) return;
  shutdownState.requested = true;
  console.log(`[chainworker] Received ${signal}, shutting down...`);
}

process.on('SIGINT', () => requestShutdown('SIGINT'));
process.on('SIGTERM', () => requestShutdown('SIGTERM'));

async function runOnce() {
  let failures = 0;
  const executionRounds = await listEligibleRounds(mode, () =>
    ChainWorkerDBController.listRoundsToExecute(batchSize)
  ).catch((error: unknown) => {
    failures++;
    console.error('[chainworker] Skipping new orders:', failureSummary(error));
    return [];
  });
  if (executionRounds.length > 0) {
    execution: for (const round of executionRounds) {
      if (shutdownState.requested) break;
      if (!round.targetTokenId) {
        failures++;
        console.error(`[chainworker] Round ${round.id} missing targetTokenId; cannot execute.`);
        continue;
      }

      try {
        const members = await ChainWorkerDBController.getRoundMembers(round.id);
        if (!members.length) throw new Error('Empty pending round');
        if (
          members.some((m) =>
            m.orderId ? m.orderStatus?.toLowerCase() !== 'matched' : m.orderStatus !== null
          )
        ) {
          throw new Error('Unconfirmed submission, review the order before retrying');
        }
        if (members.every((member) => member.orderId)) {
          await ChainWorkerDBController.markRoundCommitted(round.id);
          continue;
        }
        if (round.marketEndAt && round.marketEndAt.getTime() <= Date.now()) {
          if (members.some((member) => member.orderId)) {
            throw new Error('Expired round with partial execution, review required');
          }
          await ChainWorkerDBController.cancelRoundAndRevertCommits(
            round.id,
            'Market expired before submission'
          );
          continue;
        }
        const invalidMembers = members
          .map((member) => ({
            member,
            missing: PolymarketController.missingMemberFields(member),
          }))
          .filter((entry) => entry.missing.length > 0);
        if (invalidMembers.length > 0) {
          const details = invalidMembers
            .map(({ member, missing }) => `${member.userId} (${missing.join(', ')})`)
            .join('; ');
          if (members.some((member) => member.orderId)) {
            throw new Error('Partially executed round missing prerequisites, review required');
          }
          await ChainWorkerDBController.cancelRoundAndRevertCommits(
            round.id,
            'Missing execution prerequisites'
          );
          console.warn(
            `[chainworker] Round ${round.id} cancelled due to missing execution prerequisites: ${details}`
          );
          continue;
        }

        let allSucceeded = true;
        let cancellation: { reason: string; submittedId?: string } | null = null;
        for (const member of members) {
          if (member.orderId) {
            continue;
          }
          let submitted = false;
          try {
            const order = await PolymarketController.placeMarketOrder({
              tokenId: round.targetTokenId,
              conditionId: round.conditionId,
              targetOutcome: round.targetOutcome,
              beforeSubmit: async () => {
                await ChainWorkerDBController.claimOrder(member.id);
                submitted = true;
              },
              commitAmount: member.commitAmount,
              member,
            });
            await ChainWorkerDBController.updateMemberOrder(member.id, order);
            member.orderId = order.orderId;
            if (!order.orderId || order.orderStatus?.toLowerCase() !== 'matched') {
              throw new Error('CLOB did not confirm a matched order, review required');
            }
          } catch (error) {
            allSucceeded = false;
            console.error(
              `[chainworker] Round ${round.id} order failed for member ${member.userId}:`,
              failureSummary(error)
            );

            const reason = cancellationReason(error, members, submitted);
            if (reason) {
              cancellation = { reason, submittedId: submitted ? member.id : undefined };
              break;
            }
            failures++;
            if (error instanceof OrderEligibilityError) break execution;
            break;
          }
        }

        if (cancellation) {
          await ChainWorkerDBController.cancelRoundAndRevertCommits(
            round.id,
            cancellation.reason,
            cancellation.submittedId
          );
          console.warn(
            `[chainworker] Round ${round.id} cancelled and commits reversed: ${cancellation.reason}`
          );
          continue;
        }

        const pendingMembers = members.filter((member) => !member.orderId);
        if (pendingMembers.length === 0 && allSucceeded) {
          await ChainWorkerDBController.markRoundCommitted(round.id);
          console.log(`[chainworker] Round ${round.id} committed.`);
        }
      } catch (error) {
        failures++;
        console.error(`[chainworker] Round ${round.id} execution failed:`, failureSummary(error));
      }
    }
  }

  const roundsToResolve = await ChainWorkerDBController.listRoundsToResolve(batchSize);
  for (const round of roundsToResolve) {
    if (shutdownState.requested) break;
    try {
      const resolution = await PolymarketController.fetchMarketResolution(round.conditionId);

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

      await ChainWorkerDBController.markRoundResolved(round.id, {
        outcome: resolvedOutcome,
        resolvedAt: resolution.resolvedAt ?? round.resolvedAt,
      });
      console.log(`[chainworker] Round ${round.id} resolved.`);
    } catch (error) {
      failures++;
      console.error(`[chainworker] Round ${round.id} failed to resolve:`, failureSummary(error));
    }
  }

  const roundsToRedeem = await ChainWorkerDBController.listRoundsToRedeem(batchSize);
  if (executionRounds.length === 0 && roundsToResolve.length === 0 && roundsToRedeem.length === 0) {
    return failures;
  }

  for (const round of roundsToRedeem) {
    if (shutdownState.requested) break;
    try {
      const resolution = await PolymarketController.fetchMarketResolutionDetails(round.conditionId);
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

      const members = await ChainWorkerDBController.getRoundMembers(round.id);
      if (members.length === 0) {
        failures++;
        console.log(`[chainworker] Round ${round.id} has no members to settle.`);
        continue;
      }

      if (!PolymarketController.isWinningResolution(round, resolution)) {
        if (members.some((member) => member.redemptionTxHash || member.redeemedAt)) {
          throw new Error('Zero payout conflicts with saved redemption');
        }
        const payouts = members.map((member) => ({
          userId: member.userId,
          payoutAmount: '0',
          redeemedAmount: '0',
          pnlAmount: (0n - BigInt(member.commitAmount)).toString(),
        }));
        await ChainWorkerDBController.settleRound(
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
        (member) => PolymarketController.redeemWinningPosition({ round, member, resolution }),
        ChainWorkerDBController.saveRedemption
      );

      await ChainWorkerDBController.settleRound(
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
      await ChainWorkerDBController.markRoundRedemptionError(round.id, message);
      console.error(`[chainworker] Round ${round.id} failed to settle:`, message);
    }
  }
  return failures;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  await initDeps();
  console.log(`[chainworker] Starting worker in ${mode} mode.`);
  console.log(`[chainworker] Poll interval ${pollIntervalMs}ms, batch size ${batchSize}.`);

  while (!shutdownState.requested) {
    const startedAt = Date.now();
    try {
      const failures = await runOnce();
      if (!shutdownState.requested) console.log(await recordHeartbeat(failures));
    } catch (error) {
      console.error('[chainworker] Polling error:', failureSummary(error));
    }

    const elapsed = Date.now() - startedAt;
    const delay = Math.max(0, pollIntervalMs - elapsed);
    if (!shutdownState.requested && delay > 0) {
      await sleep(delay);
    }
  }

  await prisma.$disconnect();
  console.log('[chainworker] Shutdown complete.');
}

void run().catch((error) => {
  console.error('[chainworker] Startup failure:', failureSummary(error));
  process.exit(1);
});
