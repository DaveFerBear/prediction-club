import type { Prisma } from '@prediction-club/db';
import {
  agentOwnerEmail,
  scheduledBudget,
  scheduledSlugs,
  utcDayStart,
} from '@prediction-club/shared';
import { v2OutcomeIndex } from '@prediction-club/shared/polymarket-contracts';
import type { PendingRound, RoundMember } from '../types/chainworker-db';
import { checkPredictorOrder } from './predictor-order';

export type OrderScope =
  | { scheduled: false; expectedProtocol: 'v1' }
  | { scheduled: true; expectedProtocol: 'v1' | 'v2' };

export class StaleScheduledOrder extends Error {}

// Ordinary orders stay on CTF. Revalidate scheduled holds both before signing
// and under the round lock before releasing a signature to the exchange.
export async function orderScope(
  tx: Prisma.TransactionClient,
  round: PendingRound,
  member: RoundMember
): Promise<OrderScope> {
  const marker = await tx.ledgerEntry.findFirst({
    where: {
      predictionRoundId: round.id,
      type: 'COMMIT',
      OR: [
        { metadata: { path: ['source'], equals: 'scheduled-agent' } },
        { metadata: { path: ['source'], equals: 'predictor-agent' } },
        { metadata: { path: ['predictionId'], string_starts_with: 'predictor:' } },
      ],
    },
    select: {
      metadata: true,
      clubId: true,
      userId: true,
      amount: true,
      asset: true,
      clubWalletId: true,
      safeAddress: true,
      club: { select: { slug: true } },
    },
  });
  // Dropping a Predictor marker must never downgrade a reservation to an
  // ordinary club order with different price, fee and signing constraints.
  if (!marker) {
    if (round.id.startsWith('predictor:')) throw new Error('Missing Predictor reservation');
    return { scheduled: false, expectedProtocol: 'v1' };
  }
  const metadata = marker.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
    throw new Error('Invalid scheduled order reservation');
  const { protocol } = metadata;
  const predictor =
    round.id.startsWith('predictor:') ||
    metadata.source === 'predictor-agent' ||
    (typeof metadata.predictionId === 'string' && metadata.predictionId.startsWith('predictor:'));
  if (
    predictor &&
    (metadata.source !== 'predictor-agent' ||
      metadata.predictionId !== round.id ||
      !round.id.startsWith('predictor:') ||
      protocol !== 'v1' ||
      Object.keys(metadata).length !== 3)
  )
    throw new Error('Invalid Predictor reservation');
  const wallet = member.clubWallet;
  const safe = wallet?.polymarketSafeAddress?.toLowerCase();
  // Strategy pins and Predictor authorizations are independent allowlists.
  if (!predictor) {
    const pinned = JSON.parse(process.env.AGENT_WRAP_SAFES_JSON || '{}')?.[marker.club.slug];
    if (
      !scheduledSlugs.some((s) => s === marker.club.slug) ||
      typeof pinned !== 'string' ||
      pinned.toLowerCase() !== safe
    )
      throw new Error('Invalid scheduled order reservation');
  }
  if (
    !wallet ||
    !safe ||
    marker.safeAddress.toLowerCase() !== safe ||
    marker.clubWalletId !== wallet.id ||
    marker.clubId !== round.clubId ||
    marker.userId !== member.userId ||
    marker.amount !== '-' + scheduledBudget ||
    marker.asset !== 'pUSD' ||
    member.commitAmount !== scheduledBudget ||
    (protocol !== 'v1' && protocol !== 'v2') ||
    !round.targetTokenId ||
    (protocol === 'v2') !== (v2OutcomeIndex(round.conditionId, round.targetTokenId) !== null)
  )
    throw new Error('Invalid scheduled order reservation');
  const record = await tx.predictionRound.findUnique({
    where: {
      id: round.id,
      clubId: round.clubId,
      createdByUserId: member.userId,
      status: 'PENDING',
      stakeTotal: scheduledBudget,
      createdAt: round.createdAt,
      members: { every: { id: member.id }, some: { id: member.id } },
      club: {
        members: {
          some: {
            userId: member.userId,
            role: 'ADMIN',
            status: 'ACTIVE',
            user: { email: { equals: agentOwnerEmail, mode: 'insensitive' } },
          },
        },
      },
    },
    select: { _count: { select: { ledgerEntries: { where: { type: 'COMMIT' } } } } },
  });
  if (record?._count.ledgerEntries !== 1) throw new Error('Invalid scheduled order scope');
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  if (round.createdAt < utcDayStart(now) || round.createdAt > now)
    throw new StaleScheduledOrder('Expired scheduled reservation');
  if (predictor) {
    const eligible = await checkPredictorOrder(tx, round, member, marker.club.slug);
    if (!eligible) throw new StaleScheduledOrder('Expired Predictor reservation');
  }
  return { scheduled: true, expectedProtocol: protocol };
}
