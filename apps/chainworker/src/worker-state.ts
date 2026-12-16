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
  payoutAmount: string;
  redemptionTxHash: string;
  redeemedAt: Date;
};

// Checkpoint each confirmed receipt before moving to the next wallet. All new
// redemptions use the pUSD adapters. Old settled rows never enter this path.
export async function redeemMembers(
  members: RoundMember[],
  redeem: (member: RoundMember) => Promise<Redemption | null>,
  save: (memberId: string, redemption: Redemption) => Promise<void>
): Promise<MemberPayout[]> {
  const payouts: MemberPayout[] = [];
  for (const member of members) {
    let receipt: Redemption;
    if (member.redemptionTxHash) {
      if (!member.redeemedAt || BigInt(member.redeemedAmount) <= 0n || member.settledAt) {
        throw new Error('Inconsistent saved redemption, review required');
      }
      receipt = {
        asset: 'pUSD',
        payoutAmount: member.redeemedAmount,
        redemptionTxHash: member.redemptionTxHash,
        redeemedAt: member.redeemedAt,
      };
    } else {
      if (member.redeemedAt || member.settledAt || BigInt(member.redeemedAmount) !== 0n) {
        throw new Error('Missing redemption receipt, review required');
      }
      const confirmed = await redeem(member);
      if (!confirmed || !confirmed.redemptionTxHash || BigInt(confirmed.payoutAmount) <= 0n) {
        throw new Error('No verified payout for winning position');
      }
      await save(member.id, confirmed);
      receipt = confirmed;
    }
    payouts.push({
      ...receipt,
      userId: member.userId,
      redeemedAmount: receipt.payoutAmount,
      pnlAmount: (BigInt(receipt.payoutAmount) - BigInt(member.commitAmount)).toString(),
    });
  }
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
