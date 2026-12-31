import type { Prisma } from '@prediction-club/db';
import { erc20Abi, parseUnits, type Address } from 'viem';
import { scheduledBudget, utcDayStart } from '@/lib/agent-orders';
import { buyReservations } from '@/lib/buy-reservations';
import { readTradingStatus } from '@/lib/polymarket-collateral';
import {
  AGENT_TREASURY_MIN_USDC,
  AGENT_TREASURY_TARGET_USDC,
  treasuryLimits,
} from './agent-funding-config';
import type { FundingApproval } from './funding-policy';
import type { Client } from './funding-transfer';
import { POLYMARKET_CONTRACTS } from '@prediction-club/shared/polymarket-contracts';

const manualMinimum = parseUnits(AGENT_TREASURY_MIN_USDC, 6);
const manualTarget = parseUnits(AGENT_TREASURY_TARGET_USDC, 6);

export async function fundingShortfall(
  tx: Prisma.TransactionClient,
  client: Client,
  approval: FundingApproval,
  walletId: string,
  safe: Address
) {
  if (approval.scope === 'manual') {
    // Preserve the established gross-balance policy for manually designated agents.
    const balance = await client.readContract({
      address: POLYMARKET_CONTRACTS.pUsd,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [safe],
    });
    if (balance < 0n || manualMinimum <= 0n || manualTarget <= manualMinimum)
      throw new Error('Invalid treasury target');
    return balance < manualMinimum ? manualTarget - balance : 0n;
  }

  // Capture holds under the club lock before reading the balance, as in round creation.
  const buys = await buyReservations(tx, approval.clubId, [approval.agentUserId]);
  // Relay submission and exchange fills may already have debited the Safe
  // before DB finality. Wait rather than funding the same hold twice.
  const withdrawal = await tx.withdrawal.findFirst({
    where: { clubWalletId: walletId, status: 'PENDING', asset: 'pUSD' },
    select: { id: true },
  });
  const inFlight = await tx.predictionRoundMember.findFirst({
    where: {
      userId: approval.agentUserId,
      filledShares: null,
      settledAt: null,
      predictionRound: {
        clubId: approval.clubId,
        settledAt: null,
        status: { in: ['PENDING', 'COMMITTED', 'RESOLVED'] },
      },
      OR: [{ orderDigest: { not: null } }, { orderId: { not: null } }],
    },
    select: { id: true },
  });
  if (withdrawal || inFlight) throw new Error('Wallet debit awaiting confirmation');
  let held = 0n;
  for (const { amount } of buys) {
    if (!/^-[1-9]\d*$/.test(amount)) throw new Error('Invalid pending buy');
    held -= BigInt(amount);
  }
  const status = await readTradingStatus(safe, client);
  if (!status.ready || status.balance < held) throw new Error('Unready or overdrawn wallet');
  const available = status.balance - held;
  const budget = BigInt(scheduledBudget);
  return available >= budget ? 0n : budget - available;
}

// Caller holds the global transaction lock until the signed hash and actual
// amount have been persisted. Count every reservation, even before confirmation.
export async function checkFundingLimits(
  tx: Prisma.TransactionClient,
  approval: FundingApproval,
  amount: bigint
) {
  const max = treasuryLimits[approval.scope];
  if (amount <= 0n || amount > max) throw new Error('Invalid treasury transfer amount');
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  const day = utcDayStart(now);
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const reservations = await tx.treasuryTransfer.findMany({
    where: { reservedAt: { gte: month } },
    select: { clubId: true, amount: true, reservedAt: true },
  });
  let daily = amount,
    monthly = amount;
  for (const row of reservations) {
    if (row.amount <= 0n) throw new Error('Invalid reservation');
    monthly += row.amount;
    if (row.reservedAt < day) continue;
    if (row.clubId === approval.clubId) throw new Error('Club funding limit reached');
    daily += row.amount;
  }
  if (daily > treasuryLimits.day || monthly > treasuryLimits.month)
    throw new Error('Treasury funding limit reached');
  return now;
}
