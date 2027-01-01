import { orderScope, type OrderScope } from './scheduled-order';
import { prisma, Prisma } from '@prediction-club/db';
import type { PendingRound, RoundMember } from '../types/chainworker-db';
import type { TradeOutcome } from './ctf-fill';
import { validHash } from './finalized-receipt';

async function reservation(tx: Prisma.TransactionClient, round: PendingRound, member: RoundMember) {
  const { clubId, id: predictionRoundId } = round;
  const { userId, clubWallet: wallet } = member;
  const entries = await tx.ledgerEntry.findMany({
    where: {
      clubId,
      predictionRoundId,
      userId,
      OR: [
        { type: 'COMMIT' },
        { type: 'ADJUSTMENT', metadata: { path: ['source'], equals: 'order-unused-budget' } },
        {
          type: 'ADJUSTMENT',
          metadata: { path: ['source'], equals: 'prediction-round-cancelled-reversal' },
        },
      ],
    },
    select: {
      id: true,
      type: true,
      amount: true,
      asset: true,
      safeAddress: true,
      clubWalletId: true,
    },
  });
  const entry = entries[0];
  if (
    entries.length !== 1 ||
    !wallet?.polymarketSafeAddress ||
    entry.type !== 'COMMIT' ||
    entry.asset !== 'pUSD' ||
    entry.safeAddress.toLowerCase() !== wallet.polymarketSafeAddress.toLowerCase() ||
    (entry.clubWalletId && entry.clubWalletId !== wallet.id) ||
    BigInt(member.commitAmount) <= 0n ||
    BigInt(entry.amount) !== -BigInt(member.commitAmount)
  )
    throw new Error('Wallet and reservation do not match this order');
  return entry;
}

// Recheck authorization and the exact reservation under the round lock after
// signing, before the signed payload leaves this process.
export async function claimOrder(
  round: PendingRound,
  member: RoundMember,
  digest: string,
  scope: OrderScope = { scheduled: false, expectedProtocol: 'v1' }
) {
  if (!validHash(digest)) throw new Error('Missing signed order hash');
  await prisma.$transaction(async (tx) => {
    const { createdByUserId, clubId, marketEndAt } = await tx.predictionRound.update({
      where: {
        id: round.id,
        clubId: round.clubId,
        conditionId: round.conditionId,
        targetTokenId: round.targetTokenId,
        status: 'PENDING',
        settledAt: null,
        members: { none: { orderStatus: 'RELEASED' } },
      },
      data: { updatedAt: new Date() },
      select: { createdByUserId: true, clubId: true, marketEndAt: true },
    });
    const wallet = member.clubWallet;
    if (
      !createdByUserId ||
      !wallet?.polymarketSafeAddress ||
      (marketEndAt && marketEndAt.getTime() <= Date.now())
    )
      throw new Error('Invalid or expired club order');
    const entry = await reservation(tx, round, member);
    if (entry.clubWalletId !== wallet.id) throw new Error('Reservation is missing its wallet');
    // Serialize the final authorization with a concurrent member removal,
    // administrator demotion or wallet disable, even on another connection.
    await tx.$queryRaw`SELECT id FROM "ClubMember" WHERE "clubId" = ${clubId}
      AND "userId" IN (${createdByUserId}, ${member.userId}) ORDER BY id FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "ClubWallet" WHERE id = ${wallet.id} FOR SHARE`;
    if (marketEndAt && marketEndAt.getTime() <= Date.now())
      throw new Error('Order expired while awaiting authorization');
    await tx.clubMember.findUniqueOrThrow({
      where: {
        clubId_userId: { clubId, userId: createdByUserId },
        status: 'ACTIVE',
        role: 'ADMIN',
      },
    });
    await tx.clubWallet.findUniqueOrThrow({
      where: {
        id: wallet.id,
        clubId,
        userId: member.userId,
        isDisabled: false,
        provisioningStatus: 'READY',
        polymarketSafeAddress: wallet.polymarketSafeAddress,
        turnkeyWalletAddress: wallet.turnkeyWalletAddress,
        club: { members: { some: { userId: member.userId, status: 'ACTIVE' } } },
      },
      select: { id: true },
    });
    const current = await orderScope(tx, round, member);
    if (
      current.scheduled !== scope.scheduled ||
      current.expectedProtocol !== scope.expectedProtocol
    )
      throw new Error('Order scope changed before submission');
    await tx.predictionRoundMember.update({
      where: {
        id: member.id,
        userId: member.userId,
        predictionRoundId: round.id,
        commitAmount: member.commitAmount,
        orderId: null,
        AND: { orderDigest: null },
        orderStatus: null,
        filledShares: null,
        settledAt: null,
        redemptionTxHash: null,
        redeemedAt: null,
      },
      data: { orderDigest: digest.toLowerCase(), orderStatus: 'SUBMITTING' },
    });
  });
}

// Only this transition converts a reservation to a position. The original
// COMMIT remains immutable, and a unique adjustment returns any unused funds.
export async function recordTrade(round: PendingRound, member: RoundMember, outcome: TradeOutcome) {
  const { orderId, ids } = outcome;
  if (
    !validHash(orderId) ||
    (member.orderDigest ?? member.orderId)?.toLowerCase() !== orderId ||
    (member.orderId && member.orderId.toLowerCase() !== orderId) ||
    (outcome.status === 'confirmed' &&
      (!ids.length ||
        !outcome.hashes.length ||
        outcome.hashes.some((hash) => !validHash(hash)) ||
        outcome.cost <= 0n ||
        outcome.shares <= 0n))
  )
    throw new Error('Invalid trade evidence');
  if (!['PENDING', 'COMMITTED', 'RESOLVED'].includes(round.status))
    throw new Error('Round no longer open');
  const cost = outcome.status === 'confirmed' ? outcome.cost : 0n;
  const refund = BigInt(member.commitAmount) - cost;
  if (refund < 0n) throw new Error('Trade exceeds reservation');
  await prisma.$transaction(async (tx) => {
    const { clubId, stakeTotal } = await tx.predictionRound.update({
      where: {
        id: round.id,
        clubId: round.clubId,
        conditionId: round.conditionId,
        targetTokenId: round.targetTokenId,
        status: round.status,
        settledAt: null,
      },
      data: { updatedAt: new Date() },
      select: { clubId: true, stakeTotal: true },
    });
    const entry = await reservation(tx, round, member);
    await tx.predictionRoundMember.update({
      where: {
        id: member.id,
        predictionRoundId: round.id,
        userId: member.userId,
        orderId: member.orderId,
        AND: { orderDigest: member.orderDigest },
        orderStatus: member.orderStatus,
        ...(outcome.status === 'failed' && {
          redemptionTxHash: null,
          redeemedAt: null,
          redemptionAttempt: { equals: Prisma.DbNull },
        }),
        settledAt: null,
        filledShares: null,
        commitAmount: member.commitAmount,
      },
      data: {
        orderId,
        orderDigest: orderId,
        orderTradeIds: ids,
        commitAmount: cost.toString(),
        ...(outcome.status === 'confirmed'
          ? {
              orderStatus: 'CONFIRMED',
              filledShares: outcome.shares.toString(),
              orderTxHashes: outcome.hashes,
              orderPrice: outcome.price,
            }
          : { orderStatus: 'RELEASED', settledAt: new Date() }),
      },
    });
    if (refund === 0n) return;
    const remaining = BigInt(stakeTotal) - refund;
    if (remaining < 0n) throw new Error('Refund exceeds round stake');
    const source = cost === 0n ? 'prediction-round-cancelled-reversal' : 'order-unused-budget';
    await tx.ledgerEntry.create({
      data: {
        id: 'reversal:' + entry.id,
        clubId,
        predictionRoundId: round.id,
        userId: member.userId,
        safeAddress: entry.safeAddress,
        clubWalletId: entry.clubWalletId,
        asset: 'pUSD',
        type: 'ADJUSTMENT',
        amount: refund.toString(),
        metadata: { source, commitId: entry.id, orderId },
      },
    });
    await tx.predictionRound.update({
      where: { id: round.id },
      data: {
        stakeTotal: remaining.toString(),
        ...(remaining === 0n && { status: 'CANCELLED' }),
      },
    });
  });
}
