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
  toEventSelector,
  zeroAddress,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import type { PendingRound, RoundMember } from '../types/chainworker-db';
import { payoutForShares, type Redemption } from '../worker-state';
import {
  positionModule,
  redeemedPusd,
  redemptionCall,
  type RedemptionTarget,
} from './ctf-redemption';
import { requireCommittedSafe, requireExclusivePosition } from './redemption-claims';
import { prepareRedemption } from './redemption-relay';
import { validHash } from './finalized-receipt';

// Pending only. A relay ID or transaction hash alone is never a verified payout.
type Attempt = {
  metadata: string;
  startedAt: number;
  safe: Address;
  conditionId: string;
  tokenId: string;
  adapter: Address;
  split?: true;
  amount: string;
  safeHash?: Hex;
  relayId?: string;
  hash?: Hex;
};

function readAttempt(
  value: Prisma.JsonValue,
  expected: Pick<Attempt, 'safe' | 'conditionId' | 'tokenId' | 'adapter' | 'split'>
): Attempt {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.safe !== expected.safe ||
    value.conditionId !== expected.conditionId ||
    value.tokenId !== expected.tokenId ||
    value.adapter !== expected.adapter ||
    value.split !== expected.split ||
    typeof value.amount !== 'string' ||
    !/^[1-9]\d*$/.test(value.amount) ||
    typeof value.metadata !== 'string' ||
    !/^redemption:[a-f0-9-]{36}$/.test(value.metadata) ||
    (value.safeHash !== undefined && !validHash(value.safeHash)) ||
    (value.relayId !== undefined && (typeof value.relayId !== 'string' || !value.relayId)) ||
    (value.hash !== undefined && (!value.relayId || !validHash(value.hash)))
  ) {
    throw new Error('Inconsistent pending redemption, review required');
  }
  return value as Attempt;
}

// One Router.redeem pulls exactly one position into its module, which burns
// those same units. A merge, transfer to a third party or extra debit fails.
function verifyV2Burn(
  receipt: TransactionReceipt,
  safe: Address,
  token: bigint,
  amount: bigint,
  split: boolean
) {
  const module = positionModule(token);
  const transfers = parseEventLogs({
    abi: erc1155Abi,
    eventName: ['TransferSingle', 'TransferBatch'],
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, contracts.positionManager)),
  });
  const [pull, burn] = transfers;
  if (
    transfers.length !== 2 ||
    !isAddressEqual(pull.args.operator, contracts.router) ||
    !isAddressEqual(pull.args.from, safe) ||
    !isAddressEqual(pull.args.to, module) ||
    !isAddressEqual(burn.args.operator, module) ||
    !isAddressEqual(burn.args.from, module) ||
    !isAddressEqual(burn.args.to, zeroAddress)
  )
    throw new Error('Unexpected V2 transfer or burn');
  for (const event of transfers) {
    const [ids, values] =
      event.eventName === 'TransferSingle'
        ? [[event.args.id], [event.args.value]]
        : [event.args.ids, event.args.values];
    if (ids.length !== 1 || values.length !== 1 || ids[0] !== token || values[0] !== amount)
      throw new Error('Unexpected V2 redemption position or amount');
  }
  return redeemedPusd(receipt, safe, payoutForShares(amount, split), 'v2');
}

// A transfer of pUSD alone cannot identify which market the Safe redeemed.
export function verifyPosition(
  receipt: TransactionReceipt,
  attempt: Pick<Attempt, 'safe' | 'safeHash' | 'tokenId' | 'adapter'> & { amount: string | null },
  split = false
) {
  const success = toEventSelector('ExecutionSuccess(bytes32,uint256)');
  const failure = toEventSelector('ExecutionFailure(bytes32,uint256)');
  const executions = receipt.logs.filter(
    (log) =>
      isAddressEqual(log.address, attempt.safe) &&
      (log.topics[0] === success || log.topics[0] === failure)
  );
  const [event] = executions;
  if (executions.length !== 1 || event.topics[0] !== success)
    throw new Error('Missing successful Safe redemption');
  const indexed = event.topics.length === 2;
  const safeHash = indexed ? event.topics[1] : event.data.slice(0, 66);
  if (
    event.topics.length > 2 ||
    event.data.length !== (indexed ? 66 : 130) ||
    BigInt('0x' + event.data.slice(-64)) !== 0n ||
    !validHash(safeHash) ||
    (attempt.safeHash && safeHash.toLowerCase() !== attempt.safeHash)
  )
    throw new Error('Unexpected Safe redemption execution or gas payment');
  const token = BigInt(attempt.tokenId);
  if (isAddressEqual(attempt.adapter, contracts.router)) {
    if (!attempt.amount) throw new Error('Missing V2 fill');
    return verifyV2Burn(receipt, attempt.safe, token, BigInt(attempt.amount), split);
  }
  const outgoing = parseEventLogs({
    abi: erc1155Abi,
    eventName: ['TransferSingle', 'TransferBatch'],
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, contracts.ctf)),
  });
  let consumed = 0n;
  for (const event of outgoing) {
    if (!isAddressEqual(event.args.from, attempt.safe)) continue;
    if (!isAddressEqual(event.args.operator, attempt.adapter))
      throw new Error('Unexpected operator for redeemed position');
    const [ids, values] =
      event.eventName === 'TransferSingle'
        ? [[event.args.id], [event.args.value]]
        : [event.args.ids, event.args.values];
    if (ids.length !== values.length) throw new Error('Invalid CTF position debit');
    for (const [i, id] of ids.entries()) {
      if (id === token) consumed += values[i];
      else if (split && values[i] !== 0n)
        throw new Error('Unexpected opposite position in split redemption');
    }
  }
  // A saved legacy split may have no original fill quantity. Reconstruct
  // it from the actual debit, never by doubling the rounded payout.
  if (attempt.amount === null ? !split || !!attempt.safeHash : consumed !== BigInt(attempt.amount))
    throw new Error('Unexpected redeemed position, review required');
  return redeemedPusd(receipt, attempt.safe, payoutForShares(consumed, split));
}

export async function redeemViaRelay(input: {
  round: PendingRound;
  member: RoundMember;
  safe: Address;
  target: RedemptionTarget;
  split?: true;
  nonce: bigint | null;
  relay: RelayClient;
  positionBalance: bigint | null;
  getReceipt: (hash: Hex) => Promise<TransactionReceipt>;
}): Promise<Redemption> {
  const { round, member, safe, target, relay, positionBalance, nonce } = input;
  if (
    target.protocol === 'v2' &&
    (target.tokenId !== round.targetTokenId || target.amount.toString() !== member.filledShares)
  )
    throw new Error('V2 redemption differs from the confirmed fill');
  const call = redemptionCall(round.conditionId, target);
  const identity = {
    safe,
    conditionId: round.conditionId,
    tokenId: round.targetTokenId,
    adapter: call.to,
    ...(input.split ? { split: true as const } : {}),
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
        orderStatus: member.orderStatus,
        filledShares: member.filledShares,
        commitAmount: member.commitAmount,
        predictionRoundId: round.id,
        predictionRound: {
          clubId: round.clubId,
          status: round.status,
          ...(input.split ? { outcome: round.outcome } : {}),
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
    if (!positionBalance || positionBalance <= 0n || nonce === null)
      throw new Error('No redeemable position');
    payoutForShares(positionBalance, !!input.split);
    if (member.filledShares != null && member.filledShares !== positionBalance.toString())
      throw new Error('Safe position conflicts with confirmed shares');
    const { clubId } = round;
    const { userId } = member;
    const checkWallet = async (tx: Prisma.TransactionClient) => {
      await requireExclusivePosition(tx, round, userId, safe);
      const wallet = await tx.clubWallet.findFirst({
        where: {
          clubId,
          userId,
          isDisabled: false,
          provisioningStatus: 'READY',
          polymarketSafeAddress: { equals: safe, mode: 'insensitive' },
          turnkeyWalletAddress: member.clubWallet?.turnkeyWalletAddress,
        },
        select: { id: true },
      });
      if (!wallet || wallet.id !== member.clubWallet?.id)
        throw new Error('Redemption wallet does not match original commitment');
      await requireCommittedSafe(tx, round, userId, wallet.id, safe);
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
    };
    await checkWallet(prisma);
    const metadata = 'redemption:' + randomUUID();
    const prepared = await prepareRedemption(
      relay,
      safe,
      round.conditionId,
      target,
      nonce,
      metadata
    );
    // No broadcast before the durable claim. A failed preflight,
    // nonce lookup or signature never leaves a phantom submission.
    attempt = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Club" WHERE id = ${clubId} FOR UPDATE`;
      await checkWallet(tx);
      return checkpoint(
        null,
        {
          ...identity,
          startedAt: Date.now(),
          amount: positionBalance.toString(),
          metadata,
          safeHash: prepared.safeHash,
        },
        tx
      );
    });
    const relayId = await prepared.submit();
    attempt = await checkpoint(attempt, { ...attempt, relayId });
  } else {
    attempt = readAttempt(member.redemptionAttempt, identity);
    if (
      input.split &&
      (!attempt.safeHash ||
        (member.filledShares !== null && member.filledShares !== attempt.amount))
    )
      throw new Error('Inconsistent split redemption checkpoint');
    if (
      target.protocol === 'v2' &&
      (!attempt.safeHash || attempt.amount !== target.amount.toString())
    )
      throw new Error('Missing or inconsistent V2 redemption checkpoint');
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
      tx.metadata !== attempt.metadata ||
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
    payoutAmount: verifyPosition(receipt, attempt, input.split).toString(),
    ...(input.split ? { split: true as const } : {}),
    redemptionTxHash: hash,
    redeemedAt: new Date(),
  };
}
