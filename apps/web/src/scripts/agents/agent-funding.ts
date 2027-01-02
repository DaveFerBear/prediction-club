import { isDeepStrictEqual } from 'node:util';
import { matchesPredictorAuthor } from '../../../../chainworker/src/controllers/predictor-policy';
import { Prisma, prisma } from '@prediction-club/db';
import { predictionSchema } from '@prediction-club/shared/predictions';
import {
  isAddress,
  isAddressEqual,
  keccak256,
  parseAbi,
  type Address,
  type PrivateKeyAccount,
} from 'viem';
import { polygon } from 'viem/chains';
import { assertWorkerCanBuy } from '../../../../chainworker/src/controllers/order-eligibility';
import { checkSafe } from '@/lib/withdrawal-relay';
import { AGENT_OWNER_EMAIL } from './shared';
import { authorizeFunding, fundingApproval, type FundingApproval } from './funding-policy';
import { assertFundingEligibility } from './funding-eligibility';
import { checkFundingLimits, fundingShortfall } from './funding-budget';
import { quoteFunding, reconcileFunding, type Client } from './funding-transfer';
import { tapGasLimitWei } from './agent-funding-config';

export type FundingIntent =
  | { scope: 'auto'; clubId: string; predictionId: string }
  | { scope: 'manual'; clubId: string; clubSlug: string };
export type FundingExecution =
  | { mode: 'preview' }
  | { mode: 'execute'; account: PrivateKeyAccount };

const ownership = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
]);

export async function checkOwner(client: Client, safe: Address, owner: Address) {
  const [owners, threshold] = await Promise.all([
    client.readContract({ address: safe, abi: ownership, functionName: 'getOwners' }),
    client.readContract({ address: safe, abi: ownership, functionName: 'getThreshold' }),
  ]);
  if (owners.length !== 1 || !isAddressEqual(owners[0], owner) || threshold !== 1n)
    throw new Error('Unexpected Safe owner or threshold');
}

// Use the operator identity, never the first member of a club or a supplied
// recipient. Hold these rows through the decision, including the final file read.
export async function lockDestination(tx: Prisma.TransactionClient, approval: FundingApproval) {
  const { clubId, agentUserId } = approval;
  await tx.$queryRaw`SELECT id FROM "Club" WHERE id=${clubId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "User" WHERE id=${agentUserId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "ClubMember" WHERE "clubId"=${clubId} AND "userId"=${agentUserId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "ClubWallet" WHERE "clubId"=${clubId} AND "userId"=${agentUserId} FOR UPDATE`;
  const users = await tx.user.findMany({
    where: { email: { equals: AGENT_OWNER_EMAIL, mode: 'insensitive' } },
    take: 2,
    select: { id: true },
  });
  if (users.length !== 1 || users[0].id !== agentUserId) throw new Error('Agent identity mismatch');
  const wallet = await tx.clubWallet.findFirstOrThrow({
    where: {
      userId: agentUserId,
      clubId,
      isDisabled: false,
      provisioningStatus: 'READY',
      user: { turnkeySubOrgId: { not: null }, turnkeyEndUserId: { not: null } },
      club: { members: { some: { userId: agentUserId, role: 'ADMIN', status: 'ACTIVE' } } },
      ...(approval.scope === 'auto'
        ? {
            polymarketApiKeyId: { not: null },
            polymarketApiSecret: { not: null },
            polymarketApiPassphrase: { not: null },
          }
        : {}),
    },
    select: {
      id: true,
      userId: true,
      clubId: true,
      turnkeyWalletAddress: true,
      polymarketSafeAddress: true,
      club: { select: { createdByUserId: true, slug: true, isPublic: true } },
    },
  });
  const { polymarketSafeAddress: safe, turnkeyWalletAddress: owner } = wallet;
  if (
    !safe ||
    !isAddress(safe) ||
    !isAddress(owner) ||
    !checkSafe(owner, safe) ||
    !isAddressEqual(safe, approval.safe) ||
    wallet.club.createdByUserId !== approval.creatorId ||
    (approval.firstMatch &&
      (wallet.id !== approval.firstMatch.walletId ||
        !wallet.club.isPublic ||
        wallet.club.slug !== approval.firstMatch.slug ||
        !isAddressEqual(owner, approval.firstMatch.owner)))
  )
    throw new Error('Invalid funding destination');
  return { id: wallet.id, safe, owner, slug: wallet.club.slug };
}

async function lockFundingRequest(
  tx: Prisma.TransactionClient,
  intent: FundingIntent,
  approval: FundingApproval
) {
  if (intent.scope === 'manual') return null;
  await tx.$queryRaw`SELECT id FROM "PredictionFundingRequest" WHERE id=${intent.predictionId} FOR UPDATE`;
  const request = await tx.predictionFundingRequest.findUniqueOrThrow({
    where: { id: intent.predictionId, clubId: intent.clubId },
  });
  // A new approval cannot fund queued history or a late delivery of an older post.
  // Leave skipped requests unprocessed so they never become trade candidates.
  const cutoff = Date.parse(approval.approvedAt);
  if (request.createdAt.getTime() < cutoff) return 'SKIPPED' as const;
  const { clubSlug, source } = predictionSchema.parse(request.payload);
  if (Date.parse(source.postedAt) < cutoff) return 'SKIPPED' as const;
  if (
    approval.firstMatch &&
    (clubSlug !== approval.firstMatch.slug || !matchesPredictorAuthor(approval.firstMatch, source))
  )
    throw new Error('Unapproved first-match author or club');
  return request;
}

// The reservation path requires an eligible request and must fail closed.
export async function lockRequest(
  tx: Prisma.TransactionClient,
  intent: FundingIntent,
  approval: FundingApproval
) {
  const request = await lockFundingRequest(tx, intent, approval);
  if (request === 'SKIPPED') throw new Error('Request predates approval');
  return request;
}

export function checkCurrent(approval: FundingApproval, expiresAt?: Date) {
  const current = authorizeFunding(approval);
  if (
    current.approvedAt !== approval.approvedAt ||
    current.approvedBy !== approval.approvedBy ||
    !isDeepStrictEqual(current.firstMatch, approval.firstMatch) ||
    tapGasLimitWei() === 0n
  )
    throw new Error('Funding approval changed or paused');
  if (expiresAt && expiresAt.getTime() <= Date.now() + 120_000)
    throw new Error('Funding request closing');
}

// Shared by the manual CLI and the queue. No signing key or database writes
// are needed to produce a quote. Never wait for finality inside the transaction.
export async function fundAgentWallet(
  client: Client,
  intent: FundingIntent,
  execution: FundingExecution
) {
  const { clubId, scope } = intent;
  if (
    (execution.mode !== 'execute' && execution.mode !== 'preview') ||
    (scope !== 'auto' && scope !== 'manual')
  )
    throw new Error('Invalid funding command');
  const approval = fundingApproval(clubId, scope);
  const { agentUserId: userId, sender } = approval;
  if (
    (execution.mode === 'execute' && !isAddressEqual(execution.account.address, sender)) ||
    (await client.getChainId()) !== polygon.id ||
    tapGasLimitWei() === 0n
  )
    throw new Error('Wrong tap sender, chain or funding paused');

  const plan = await prisma.$transaction(
    async (tx) => {
      // One treasury budget and one sender nonce sequence across workers, clubs
      // and scopes. No other transaction can pass the limits before this commits.
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(701242815, 1)`;
      const wallet = await lockDestination(tx, approval);
      const { id, safe, owner } = wallet;
      if (intent.scope === 'manual' && wallet.slug !== intent.clubSlug)
        throw new Error('Club changed');
      const request = await lockFundingRequest(tx, intent, approval);
      if (request === 'SKIPPED') return { status: 'SKIPPED' as const, clubId };
      if (request?.processedAt) return { status: 'PROCESSED' as const, clubId };
      const outstanding = await tx.clubWallet.findFirst({
        where: { pendingFunding: { not: Prisma.DbNull } },
        select: { id: true },
      });
      if (
        outstanding ||
        (await tx.treasuryTransfer.findFirst({
          where: { confirmedAt: null },
          select: { txHash: true },
        }))
      )
        throw new Error('Previous tap transfer needs reconciliation');

      if (request) {
        checkCurrent(approval, request.expiresAt);
        // Preserve the current X binding during the quote.
        await tx.$queryRaw`SELECT id FROM "XAccount" WHERE "clubId"=${clubId} FOR SHARE`;
        await assertWorkerCanBuy();
        await assertFundingEligibility(tx, request);
      }
      const amount = await fundingShortfall(tx, client, approval, id, safe);
      if (!amount) {
        await checkOwner(client, safe, owner);
        checkCurrent(approval, request?.expiresAt);
        if (request && execution.mode === 'execute')
          await tx.predictionFundingRequest.update({
            where: { id: request.id },
            data: { processedAt: new Date() },
          });
        return { status: 'SUFFICIENT' as const, clubId };
      }
      const quote = await quoteFunding(client, sender, safe, amount);
      await checkOwner(client, safe, owner);
      const reservedAt = await checkFundingLimits(tx, approval, amount);
      checkCurrent(approval, request?.expiresAt);
      if (execution.mode === 'preview')
        return { status: 'PREVIEW' as const, clubId, safeAddress: safe, amount };
      if (execution.mode !== 'execute' || !isAddressEqual(execution.account.address, sender))
        throw new Error('Unexpected funding sender');
      const signed = await execution.account.signTransaction(quote);
      const txHash = keccak256(signed);
      const pending = { hash: txHash, nonce: quote.nonce, sender, safe, amount: amount.toString() };
      await tx.treasuryTransfer.create({
        data: {
          txHash,
          predictionId: request?.id,
          clubId,
          walletId: id,
          agentUserId: userId,
          sender,
          safe,
          amount,
          approvedBy: approval.approvedBy,
          approvedAt: new Date(approval.approvedAt),
          reservedAt,
        },
      });
      await tx.clubWallet.update({
        where: {
          id,
          clubId,
          userId,
          polymarketSafeAddress: safe,
          pendingFunding: { equals: Prisma.DbNull },
        },
        data: { pendingFunding: pending },
        select: { id: true },
      });
      if (request)
        await tx.predictionFundingRequest.update({
          where: { id: request.id, processedAt: null },
          data: { processedAt: reservedAt },
        });
      return { status: 'RESERVED' as const, txHash, signed, expiresAt: request?.expiresAt };
    },
    { timeout: 40_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }
  );

  if (plan.status !== 'RESERVED') return plan;
  // The committed hash survives a process failure or uncertain RPC result.
  // A revocation here also leaves a checkpoint for manual review.
  checkCurrent(approval, plan.expiresAt);
  if ((await client.sendRawTransaction({ serializedTransaction: plan.signed })) !== plan.txHash)
    throw new Error('Unexpected funding transaction hash');
  const result = await reconcileFunding(client, plan.txHash);
  if (!result) throw new Error('Funding checkpoint already handled, verify the receipt');
  return result;
}
