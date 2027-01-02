import type { Prisma } from '@prediction-club/db';
import type { Address } from 'viem';

import {
  agentOwnerEmail,
  scheduledBudget,
  scheduledSlugs,
  utcDayStart,
} from '@prediction-club/shared';
export { agentOwnerEmail, scheduledBudget, scheduledSlugs, utcDayStart };

export function scheduledWalletFilter(userId: string, slug: string, address: Address) {
  return {
    userId,
    isDisabled: false,
    provisioningStatus: 'READY',
    polymarketSafeAddress: { equals: address, mode: 'insensitive' },
    user: {
      email: { equals: agentOwnerEmail, mode: 'insensitive' },
      turnkeySubOrgId: { not: null },
      turnkeyEndUserId: { not: null },
    },
    polymarketApiKeyId: { not: null },
    polymarketApiPassphrase: { not: null },
    polymarketApiSecret: { not: null },
    club: { slug, members: { some: { userId, status: 'ACTIVE', role: 'ADMIN' } } },
  } satisfies Prisma.ClubWalletWhereInput;
}

// Caller holds the same club lock used for withdrawals and all commits.
// Count cancelled and failed attempts too. A retry must never spend twice.
export async function reserveAgentDay(
  tx: Prisma.TransactionClient,
  input: { adminUserId: string; clubSlug: string; commitAmount: string },
  clubId: string,
  safe: Address,
  wallet?: { id: string; safeAddress: string }
) {
  const { LedgerError } = await import('@/controllers/LedgerController');
  if (
    !scheduledSlugs.some((s) => s === input.clubSlug) ||
    input.commitAmount !== scheduledBudget ||
    !wallet ||
    wallet.safeAddress.toLowerCase() !== safe.toLowerCase()
  )
    throw new LedgerError('AGENT_SCOPE', 'Scheduled club, wallet or amount mismatch.');
  const allowed = await tx.clubWallet.findFirst({
    where: {
      id: wallet.id,
      clubId,
      ...scheduledWalletFilter(input.adminUserId, input.clubSlug, safe),
    },
    select: { id: true },
  });
  if (!allowed) throw new LedgerError('AGENT_SCOPE', 'Agent wallet is no longer eligible.');
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  const existing = await tx.predictionRound.findFirst({
    where: {
      clubId,
      createdByUserId: input.adminUserId,
      OR: [{ createdAt: { gte: utcDayStart(now) } }, { status: 'PENDING' }],
    },
    select: { id: true },
  });
  if (existing)
    throw new LedgerError(
      'AGENT_DAILY_LIMIT',
      'Already attempted today or an older order is pending.'
    );
  return now;
}
