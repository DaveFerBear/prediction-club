import { writeFile } from 'node:fs/promises';
import type { MemberPayout, RoundMember } from './types/chainworker-db';

export function workerMode(raw = 'settlement-only') {
  if (raw === 'full' || raw === 'settlement-only') return raw;
  throw new Error('CHAINWORKER_MODE must be settlement-only or full');
}

// Never print an SDK exception object. It can include signed headers or a connection URL.
export function failureSummary(error: unknown) {
  if (!(error instanceof Error)) return 'Unexpected worker error';
  const code = 'code' in error ? String(error.code) : '';
  if (/^[A-Z][A-Z0-9_]{2,32}$/.test(code)) return code;
  const message = error.message.split('\n')[0].trim();
  if (
    error.name !== 'Error' ||
    !message ||
    /https?:|postgres|private|secret|passphrase|authorization|api.?key|[a-z0-9+/=_-]{40}/i.test(
      message
    )
  ) {
    return 'Worker operation failed';
  }
  return message.slice(0, 180);
}

export async function recordHeartbeat(failures: number, path = '/tmp/chainworker-heartbeat') {
  // The Docker healthcheck measures completed polls. The log metric also captures round failures.
  await writeFile(path, String(Date.now()), { mode: 0o600, flag: 'w' });
  return `[chainworker] heartbeat ok=${failures === 0} failures=${failures}`;
}

export type Redemption = {
  asset: 'pUSD';
  split?: true;
  payoutAmount: string;
  redemptionTxHash: string;
  redeemedAt: Date;
};

// Contract arithmetic is in integer base units. A half-share remainder
// rounds down. Never submit a claim with no verifiable cash credit.
export function payoutForShares(shares: bigint, split: boolean): bigint {
  const amount = split ? shares / 2n : shares;
  if (amount <= 0n) throw new Error('No positive redemption payout');
  return amount;
}

// A historical round can already have legacy payouts. Only this explicit marker
// distinguishes a verified pUSD checkpoint from an older USDC.e receipt.
export const pendingRepair = 'Historical pUSD receipt pending reconciliation';
type RedemptionMode = 'live' | 'historical';

export function savedRedemption(member: RoundMember, mode: RedemptionMode): Redemption | null {
  if (!member.redemptionTxHash) {
    if (
      (mode === 'live' && member.settledAt) ||
      member.redeemedAt ||
      BigInt(member.redeemedAmount) !== 0n ||
      member.redemptionError === pendingRepair
    ) {
      throw new Error('Missing redemption receipt, review required');
    }
    return null;
  }
  if (
    member.redemptionAttempt != null ||
    !member.redeemedAt ||
    BigInt(member.redeemedAmount) <= 0n ||
    (mode === 'historical') !== (member.redemptionError === pendingRepair)
  ) {
    throw new Error('Inconsistent saved redemption, review required');
  }
  return {
    asset: 'pUSD',
    payoutAmount: member.redeemedAmount,
    redemptionTxHash: member.redemptionTxHash,
    redeemedAt: member.redeemedAt,
  };
}

// Credit independently. An unavailable wallet must not hold up later wallets,
// but the round can only finish once all eligible members have been credited.
export async function redeemMembers(
  members: RoundMember[],
  redeem: (member: RoundMember) => Promise<Redemption | null>,
  save: (memberId: string, redemption: Redemption) => Promise<void>,
  mode: RedemptionMode = 'live',
  verifySaved?: (member: RoundMember, receipt: Redemption) => Promise<void>,
  split = false
): Promise<MemberPayout[]> {
  const payouts: MemberPayout[] = [];
  const errors: unknown[] = [];
  for (const member of members) {
    try {
      let receipt = savedRedemption(member, mode);
      if (receipt) {
        if (split) receipt.split = true;
        // Older checkpoints were written on the first mined receipt, before
        // finality was enforced. Verify them before issuing a credit.
        if (mode === 'historical' || !member.settledAt) {
          if (!verifySaved) throw new Error('Saved redemption requires finality verification');
          await verifySaved(member, receipt);
          if (mode === 'live') await save(member.id, receipt);
        }
      } else {
        receipt = await redeem(member);
        if (!receipt || !receipt.redemptionTxHash || BigInt(receipt.payoutAmount) <= 0n) {
          throw new Error('No verified payout for winning position');
        }
        if ((receipt.split === true) !== split) throw new Error('Receipt payout type changed');
        await save(member.id, receipt);
      }
      payouts.push({
        ...receipt,
        userId: member.userId,
        redeemedAmount: receipt.payoutAmount,
        pnlAmount: (BigInt(receipt.payoutAmount) - BigInt(member.commitAmount)).toString(),
      });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
  return payouts;
}

// The relayer SDK prints signed Safe payloads directly to console.log. Only
// forward the worker's own plain text records to the Docker log collector.
export function installWorkerLogging() {
  for (const method of ['log', 'warn', 'error'] as const) {
    const output = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      if (typeof args[0] !== 'string' || !args[0].startsWith('[chainworker]')) return;
      output(...args.filter((arg) => typeof arg === 'string'));
    };
  }
}
