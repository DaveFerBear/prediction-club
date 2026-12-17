import { randomUUID } from 'node:crypto';
import type { RelayClient } from '@polymarket/builder-relayer-client';
import {
  prisma,
  Prisma,
  hasRecentRedemption,
  SAFE_SUBMISSION_WINDOW_MS,
} from '@prediction-club/db';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  erc1155Abi,
  isAddressEqual,
  parseEventLogs,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import type { PendingRound, RoundMember } from '../types/chainworker-db';
import type { Redemption } from '../worker-state';
import { type ctfRedemption, redeemedPusd } from './ctf-redemption';

// Pending only. A relay ID or transaction hash alone is never a verified payout.
type Attempt = {
  metadata: string;
  startedAt: number;
  safe: Address;
  conditionId: string;
  tokenId: string;
  adapter: Address;
  amount: string;
  relayId?: string;
  hash?: Hex;
};

const validHash = (value: unknown): value is Hex =>
  typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value) && BigInt(value) !== 0n;

function readAttempt(
  value: Prisma.JsonValue,
  expected: Pick<Attempt, 'safe' | 'conditionId' | 'tokenId' | 'adapter'>
): Attempt {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.safe !== expected.safe ||
    value.conditionId !== expected.conditionId ||
    value.tokenId !== expected.tokenId ||
    value.adapter !== expected.adapter ||
    typeof value.amount !== 'string' ||
    !/^[1-9]\d*$/.test(value.amount) ||
    typeof value.metadata !== 'string' ||
    !/^redemption:[a-f0-9-]{36}$/.test(value.metadata) ||
    (value.relayId !== undefined && (typeof value.relayId !== 'string' || !value.relayId)) ||
    (value.hash !== undefined && (!value.relayId || !validHash(value.hash)))
  ) {
    throw new Error('Inconsistent pending redemption, review required');
  }
  return value as Attempt;
}

// A transfer of pUSD alone cannot identify which market the Safe redeemed.
function verifyPosition(receipt: TransactionReceipt, attempt: Attempt) {
  if (
    receipt.transactionHash.toLowerCase() !== attempt.hash?.toLowerCase() ||
    receipt.logs.some(
      (log) =>
        log.removed || log.transactionHash.toLowerCase() !== receipt.transactionHash.toLowerCase()
    )
  ) {
    throw new Error('Redemption receipt transaction mismatch');
  }
  const outgoing = parseEventLogs({
    abi: erc1155Abi,
    eventName: ['TransferSingle', 'TransferBatch'],
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, contracts.ctf)),
  });
  const token = BigInt(attempt.tokenId);
  let consumed = 0n;
  for (const event of outgoing) {
    if (!isAddressEqual(event.args.from, attempt.safe)) continue;
    if (event.eventName === 'TransferSingle') {
      if (event.args.id === token) consumed += event.args.value;
    } else {
      for (const [i, id] of event.args.ids.entries()) {
        if (id === token) consumed += event.args.values[i];
      }
    }
  }
  if (consumed !== BigInt(attempt.amount))
    throw new Error('Unexpected redeemed position, review required');
  return redeemedPusd(receipt, attempt.safe, consumed);
}

export async function redeemViaRelay(input: {
  round: PendingRound;
  member: RoundMember;
  safe: Address;
  call: ReturnType<typeof ctfRedemption>;
  relay: RelayClient;
  positionBalance: bigint | null;
  getReceipt: (hash: Hex) => Promise<TransactionReceipt>;
}): Promise<Redemption> {
  const { round, member, safe, call, relay, positionBalance } = input;
  const identity = {
    safe,
    conditionId: round.conditionId,
    tokenId: round.targetTokenId,
    adapter: call.to,
  };

  // Compare-and-set all progress, including the claim before any relay POST.
  async function checkpoint(
    previous: Attempt | null,
    next: Attempt,
    tx: Prisma.TransactionClient = prisma
  ) {
    const { count } = await tx.predictionRoundMember.updateMany({
      where: {
        id: member.id,
        userId: member.userId,
        settledAt: member.settledAt,
        predictionRoundId: round.id,
        predictionRound: {
          clubId: round.clubId,
          status: round.status,
          settledAt: round.settledAt,
          conditionId: round.conditionId,
          targetTokenId: round.targetTokenId,
        },
        redemptionTxHash: null,
        redeemedAt: null,
        redeemedAmount: '0',
        redemptionAttempt: { equals: previous ?? Prisma.DbNull },
      },
      data: { redemptionAttempt: next },
    });
    if (count !== 1) throw new Error('Redemption state changed, reload before retrying');
    return next;
  }

  let attempt: Attempt;
  if (member.redemptionAttempt == null) {
    if (!positionBalance || positionBalance <= 0n) throw new Error('No redeemable position');
    const { clubId } = round;
    const { userId } = member;
    attempt = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Club" WHERE id = ${clubId} FOR UPDATE`;
      const withdrawal = await tx.withdrawal.findFirst({
        where: {
          clubWallet: { clubId, userId },
          status: 'PENDING',
          submittedAt: { gt: new Date(Date.now() - SAFE_SUBMISSION_WINDOW_MS) },
        },
        select: { id: true },
      });
      if (withdrawal || (await hasRecentRedemption(tx, clubId, userId)))
        throw new Error('Waiting for a recent Safe transaction before redemption');
      return checkpoint(
        null,
        {
          ...identity,
          startedAt: Date.now(),
          amount: positionBalance.toString(),
          metadata: 'redemption:' + randomUUID(),
        },
        tx
      );
    });
    const response = await relay.execute([call], attempt.metadata);
    if (!response.transactionID) throw new Error('Ambiguous redemption submission');
    attempt = await checkpoint(attempt, { ...attempt, relayId: response.transactionID });
  } else {
    attempt = readAttempt(member.redemptionAttempt, identity);
  }

  let relayId = attempt.relayId;
  if (!relayId) {
    // The process may have died after POST but before recording the relay ID.
    // Never guess from wallet balance or sign a second transaction.
    const matches = (await relay.getTransactions()).filter(
      (tx) => tx.metadata === attempt.metadata
    );
    if (matches.length !== 1 || !matches[0].transactionID)
      throw new Error('Ambiguous redemption submission, review required');
    relayId = matches[0].transactionID;
    attempt = await checkpoint(attempt, { ...attempt, relayId });
  }
  let hash = attempt.hash;
  if (!hash) {
    // Limit time spent in one worker cycle. Future polls resume the same ID.
    const tx = await relay.pollUntilState(
      relayId,
      ['STATE_MINED', 'STATE_CONFIRMED'],
      'STATE_FAILED',
      3,
      1500
    );
    if (!tx || tx.transactionID !== relayId || !validHash(tx.transactionHash)) {
      throw new Error('Redemption not confirmed, verify relay status');
    }
    if (
      tx.proxyAddress?.toLowerCase() !== safe.toLowerCase() ||
      tx.to?.toLowerCase() !== call.to.toLowerCase() ||
      tx.data?.toLowerCase() !== call.data.toLowerCase()
    ) {
      throw new Error('Relay transaction does not match expected redemption');
    }
    hash = tx.transactionHash;
    attempt = await checkpoint(attempt, { ...attempt, hash });
  }
  const receipt = await input.getReceipt(hash);
  return {
    asset: 'pUSD',
    payoutAmount: verifyPosition(receipt, attempt).toString(),
    redemptionTxHash: hash,
    redeemedAt: new Date(),
  };
}
