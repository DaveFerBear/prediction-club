import { Prisma, prisma } from '@prediction-club/db';
import { scheduledBudget, utcDayStart } from '@prediction-club/shared';
import { predictionSchema } from '@prediction-club/shared/predictions';
import { isAddressEqual } from 'viem';
import { assertWorkerCanBuy } from '../../../../chainworker/src/controllers/order-eligibility';
import {
  matchesPredictorAuthor,
  predictorPolicy,
} from '../../../../chainworker/src/controllers/predictor-policy';
import { checkCurrent, checkOwner, lockDestination, lockRequest } from './agent-funding';
import { treasuryLimits } from './agent-funding-config';
import { fundingShortfall } from './funding-budget';
import { assertFundingEligibility } from './funding-eligibility';
import { fundingApproval } from './funding-policy';
import type { Client } from './funding-transfer';

const skipped = { status: 'SKIPPED' } as const;
const dbTime = async (tx: Prisma.TransactionClient) =>
  (await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0].now;

// Count full original budgets even after fills, cancellation, settlement or payout.
// This is independent of transfer spending and covers all Predictor clubs, including
// earlier destinations that have since been removed from the operator policy.
async function withinTradeLimits(
  tx: Prisma.TransactionClient,
  clubId: string,
  userId: string,
  now: Date
) {
  const day = utcDayStart(now);
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const existing = await tx.predictionRound.findFirst({
    where: {
      clubId,
      createdByUserId: userId,
      OR: [{ createdAt: { gte: day } }, { status: 'PENDING' }],
    },
    select: { id: true },
  });
  if (existing) return false;
  const attempts = await tx.predictionRound.findMany({
    where: { id: { startsWith: 'predictor:' }, createdAt: { gte: month } },
    select: { createdAt: true },
  });
  const today = attempts.filter((a) => a.createdAt >= day).length;
  return (
    BigInt(today + 1) * treasuryLimits.auto <= treasuryLimits.day &&
    BigInt(attempts.length + 1) * treasuryLimits.auto <= treasuryLimits.month
  );
}

// Never sign here. One reservation, member and ledger hold are committed together.
// The real order goes through Chainworker's pre-sign and locked release checks.
export async function reservePrediction(client: Client, id: string, mode: 'preview' | 'execute') {
  if (
    process.env.AGENT_TAP_PRIVATE_KEY !== undefined ||
    !['preview', 'execute'].includes(mode) ||
    !id.startsWith('predictor:') ||
    scheduledBudget !== treasuryLimits.auto.toString() ||
    (await client.getChainId()) !== 137
  )
    throw new Error('Unexpected trading environment');
  const policy = predictorPolicy();
  const { clubId } = await prisma.predictionFundingRequest.findUniqueOrThrow({
    where: { id },
    select: { clubId: true },
  });
  const pin = policy.clubs.find((p) => p.clubId === clubId);
  const approval = fundingApproval(clubId, 'auto');
  if (
    !pin ||
    pin.agentUserId !== approval.agentUserId ||
    pin.creatorId !== approval.creatorId ||
    !isAddressEqual(pin.safe, approval.safe)
  )
    throw new Error('Destination not approved for trading');
  const userId = pin.agentUserId;
  return prisma.$transaction(
    async (tx) => {
      // Same advisory lock/order as funding. Also serializes the pilot-wide daily and monthly counters.
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(701242815, 1)`;
      const wallet = await lockDestination(tx, approval);
      const request = await lockRequest(tx, { scope: 'auto', clubId, predictionId: id }, approval);
      const start = await dbTime(tx);
      if (
        !request?.processedAt ||
        request.processedAt < request.createdAt ||
        request.processedAt > start
      )
        throw new Error('Funding has not been processed');
      if (await tx.predictionRound.findUnique({ where: { id }, select: { id: true } }))
        return skipped;
      const { source } = predictionSchema.parse(request.payload);
      const cutoff = Math.max(
        Date.parse(policy.enabledAt),
        Date.parse(pin.enabledAt ?? policy.enabledAt),
        Date.parse(approval.approvedAt)
      );
      if (
        !matchesPredictorAuthor(pin, source) ||
        Date.parse(source.postedAt) < cutoff ||
        request.createdAt.getTime() < cutoff ||
        wallet.slug !== pin.slug ||
        wallet.id !== pin.walletId ||
        !isAddressEqual(wallet.owner, pin.owner)
      )
        throw new Error('Source or wallet outside trade policy');
      await tx.clubWallet.findFirstOrThrow({
        where: {
          id: wallet.id,
          pendingFunding: { equals: Prisma.DbNull },
          club: { isPublic: true },
          provisionedAt: { not: null },
        },
        select: { id: true },
      });
      const transfer = await tx.treasuryTransfer.findUnique({ where: { predictionId: id } });
      if (
        transfer &&
        (!transfer.confirmedAt ||
          transfer.confirmedAt < transfer.reservedAt ||
          transfer.confirmedAt > start ||
          transfer.reservedAt < request.createdAt ||
          transfer.reservedAt > request.processedAt ||
          transfer.safe.toLowerCase() !== pin.safe.toLowerCase() ||
          transfer.agentUserId !== userId ||
          transfer.walletId !== pin.walletId ||
          transfer.clubId !== clubId ||
          transfer.sender.toLowerCase() !== approval.sender.toLowerCase() ||
          transfer.approvedAt.getTime() !== Date.parse(approval.approvedAt) ||
          transfer.amount <= 0n ||
          transfer.amount > treasuryLimits.auto)
      )
        throw new Error('Missing or mismatched funding receipt');
      if (!(await withinTradeLimits(tx, clubId, userId, start))) return skipped;
      await tx.$queryRaw`SELECT id FROM "XAccount" WHERE "clubId"=${clubId} FOR SHARE`;
      checkCurrent(approval, request.expiresAt);
      await assertWorkerCanBuy();
      const market = await assertFundingEligibility(tx, request);
      if (
        !market.marketSlug ||
        !/^[-a-zA-Z0-9_]{1,512}$/.test(market.marketSlug) ||
        (await fundingShortfall(tx, client, approval, wallet.id, wallet.safe)) !== 0n
      )
        throw new Error('Missing slug or insufficient available funds');
      await checkOwner(client, wallet.safe, wallet.owner);
      const createdAt = await dbTime(tx);
      if (utcDayStart(start).getTime() !== utcDayStart(createdAt).getTime()) return skipped;
      checkCurrent(approval, request.expiresAt);
      if (JSON.stringify(predictorPolicy()) !== JSON.stringify(policy))
        throw new Error('Policy changed');
      if (mode === 'preview') return { status: 'PREVIEW' } as const;
      await tx.predictionRound.create({
        data: {
          id,
          clubId,
          createdByUserId: userId,
          createdAt,
          status: 'PENDING',
          conditionId: market.conditionId,
          marketId: market.marketId,
          marketSlug: market.marketSlug,
          marketTitle: market.marketTitle,
          marketEndAt: market.marketEndAt,
          targetTokenId: market.targetTokenId,
          targetOutcome: market.targetOutcome,
          commentary: `Unofficial club interpretation of [@${source.handle} on X](https://x.com/${source.handle}/status/${source.postId}).`,
          stakeTotal: scheduledBudget,
          members: { create: { userId, commitAmount: scheduledBudget } },
        },
        select: { id: true },
      });
      await tx.ledgerEntry.create({
        data: {
          predictionRoundId: id,
          clubId,
          userId,
          clubWalletId: pin.walletId,
          safeAddress: wallet.safe,
          type: 'COMMIT',
          amount: '-' + scheduledBudget,
          asset: 'pUSD',
          metadata: { source: 'predictor-agent', protocol: 'v1', predictionId: id },
        },
        select: { id: true },
      });
      return { status: 'RESERVED' } as const;
    },
    { timeout: 40000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }
  );
}
