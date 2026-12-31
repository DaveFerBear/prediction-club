import { Prisma, prisma } from '@prediction-club/db';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  encodeFunctionData,
  erc20Abi,
  isAddress,
  isAddressEqual,
  isHash,
  zeroHash,
  type Address,
  type Hex,
} from 'viem';
import { polygon } from 'viem/chains';
import { z } from 'zod';
import { LedgerController } from '@/controllers/LedgerController';
import { type createPolymarketPublicClient } from '@/lib/polymarket';

import { tapGasLimitWei, treasuryLimits } from './agent-funding-config';
export type Client = ReturnType<typeof createPolymarketPublicClient>;
const pendingSchema = z
  .object({
    hash: z.custom<Hex>(
      (value) => typeof value === 'string' && isHash(value) && value !== zeroHash
    ),
    nonce: z.number().int().safe().nonnegative(),
    sender: z.string(),
    safe: z.string(),
    amount: z.string().regex(/^[1-9]\d*$/),
  })
  .strict();
type Pending = z.infer<typeof pendingSchema>;

// Build the same bounded transaction for preview and live execution. The
// caller authorizes the fixed recipient and amount again before signing.
export async function quoteFunding(client: Client, from: Address, safe: Address, amount: bigint) {
  const token = { address: contracts.pUsd, abi: erc20Abi } as const;
  const transfer = { ...token, functionName: 'transfer', args: [safe, amount] } as const;
  const [simulation, estimate, fees, nonce, queued, nativeBalance] = await Promise.all([
    client.simulateContract({ ...transfer, account: from }),
    client.estimateContractGas({ ...transfer, account: from }),
    client.estimateFeesPerGas({ type: 'eip1559' }),
    client.getTransactionCount({ address: from, blockTag: 'latest' }),
    client.getTransactionCount({ address: from, blockTag: 'pending' }),
    client.getBalance({ address: from }),
  ]);
  const gas = (estimate * 12n + 9n) / 10n;
  const { maxFeePerGas, maxPriorityFeePerGas } = fees;
  if (
    simulation.result !== true ||
    !Number.isSafeInteger(nonce) ||
    nonce < 0 ||
    nonce !== queued ||
    estimate < 21_000n ||
    gas > 200_000n ||
    maxFeePerGas <= 0n ||
    maxPriorityFeePerGas < 0n ||
    maxPriorityFeePerGas > maxFeePerGas ||
    gas * maxFeePerGas > tapGasLimitWei() ||
    gas * maxFeePerGas > nativeBalance
  )
    throw new Error('Unsafe funding quote or pending tap transaction');

  return {
    chainId: polygon.id,
    type: 'eip1559' as const,
    to: contracts.pUsd,
    data: encodeFunctionData(transfer),
    value: 0n,
    nonce,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
  };
}
async function verifyFunding(client: Client, pending: Pending) {
  const { hash, sender } = pending;
  const receipt = await client.waitForTransactionReceipt({
    hash,
    confirmations: 5,
    timeout: 45_000,
    checkReplacement: false,
  });
  const [finalized, block, tx] = await Promise.all([
    client.getBlock({ blockTag: 'finalized' }),
    client.getBlock({ blockNumber: receipt.blockNumber }),
    client.getTransaction({ hash }),
  ]);
  if (
    tx.hash !== hash ||
    tx.chainId !== polygon.id ||
    tx.nonce !== pending.nonce ||
    tx.from.toLowerCase() !== sender.toLowerCase() ||
    !tx.to ||
    !isAddressEqual(tx.to, contracts.pUsd) ||
    tx.value !== 0n ||
    tx.blockHash !== receipt.blockHash ||
    tx.blockNumber !== receipt.blockNumber ||
    receipt.blockNumber <= 0n ||
    tx.blockNumber !== receipt.blockNumber ||
    !isAddress(pending.safe) ||
    tx.input !==
      encodeFunctionData({
        abi: erc20Abi,
        functionName: 'transfer',
        args: [pending.safe, BigInt(pending.amount)],
      }) ||
    receipt.status !== 'success' ||
    receipt.transactionHash !== hash ||
    receipt.from.toLowerCase() !== sender.toLowerCase() ||
    !receipt.to ||
    !isAddressEqual(receipt.to, contracts.pUsd) ||
    finalized.number == null ||
    finalized.number < receipt.blockNumber ||
    !finalized.hash ||
    !isHash(finalized.hash) ||
    finalized.hash === zeroHash ||
    (finalized.number === block.number && finalized.hash !== block.hash) ||
    !receipt.blockHash ||
    !isHash(receipt.blockHash) ||
    receipt.blockHash === zeroHash ||
    block.hash !== receipt.blockHash ||
    block.number !== receipt.blockNumber ||
    receipt.logs.some(
      (log) =>
        log.removed ||
        log.transactionHash !== hash ||
        log.blockHash !== block.hash ||
        log.blockNumber !== block.number
    )
  )
    throw new Error('Funding receipt is not a finalized tap transfer');
  return receipt;
}

// Receipt recovery needs only the public checkpoint. It must keep working
// when an operator removes the key, revokes a club or stops all payments.
export async function reconcileFunding(client: Client, expectedHash?: Hex) {
  if ((await client.getChainId()) !== polygon.id) throw new Error('Wrong funding chain');
  const wallets = await prisma.clubWallet.findMany({
    where: { pendingFunding: { not: Prisma.DbNull } },
    select: {
      id: true,
      clubId: true,
      userId: true,
      polymarketSafeAddress: true,
      pendingFunding: true,
    },
    take: 2,
  });
  if (wallets.length === 0) {
    if (expectedHash) {
      const settled = await prisma.treasuryTransfer.findUniqueOrThrow({
        where: { txHash: expectedHash },
      });
      if (!settled.confirmedAt) throw new Error('Funding reconciliation required');
      return {
        status: 'FUNDED' as const,
        clubId: settled.clubId,
        safeAddress: settled.safe,
        txHash: expectedHash,
        amount: settled.amount,
      };
    }
    if (await prisma.treasuryTransfer.findFirst({ where: { confirmedAt: null } }))
      throw new Error('Missing funding checkpoint');
    return null;
  }
  if (wallets.length !== 1) throw new Error('Ambiguous funding checkpoint');
  const { id, userId, clubId, polymarketSafeAddress, pendingFunding } = wallets[0];
  const pending = pendingSchema.parse(pendingFunding);
  if (expectedHash && pending.hash !== expectedHash) throw new Error('Funding checkpoint changed');
  if (
    !isAddress(pending.sender) ||
    !isAddress(pending.safe) ||
    !polymarketSafeAddress ||
    !isAddress(polymarketSafeAddress) ||
    !isAddressEqual(pending.safe, polymarketSafeAddress) ||
    BigInt(pending.amount) > treasuryLimits.manual
  )
    throw new Error('Invalid pending funding wallet');
  const reservation = await prisma.treasuryTransfer.findUnique({ where: { txHash: pending.hash } });
  if (reservation) {
    if (
      reservation.walletId !== id ||
      reservation.clubId !== clubId ||
      reservation.agentUserId !== userId ||
      reservation.amount !== BigInt(pending.amount) ||
      reservation.safe !== pending.safe ||
      reservation.sender !== pending.sender
    )
      throw new Error('Funding reservation mismatch');
  } else {
    // Pre-migration payments can only be attributed to a separately pinned sender.
    const tap = process.env.AGENT_TAP_ADDRESS;
    if (!tap || !isAddress(tap) || !isAddressEqual(pending.sender, tap))
      throw new Error('Unknown legacy funding sender');
  }
  const receipt = await verifyFunding(client, pending);
  await LedgerController.recordDeposit({
    safeAddress: pending.safe,
    clubId,
    userId,
    amount: pending.amount,
    txHash: pending.hash,
    receipt: async () => receipt,
    metadata: {
      source: 'agent-treasury-tap',
      chainId: polygon.id,
      predictionId: reservation?.predictionId ?? null,
    },
  });
  // A crash between the ledger credit and this transaction is safe. The
  // ledger enforces one matching deposit per transaction hash.
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.clubWallet.updateMany({
      where: { id, userId, clubId, pendingFunding: { equals: pending } },
      data: { pendingFunding: Prisma.DbNull },
    });
    if (count === 0) {
      const settled = await tx.treasuryTransfer.findUnique({ where: { txHash: pending.hash } });
      if (!settled?.confirmedAt) throw new Error('Funding checkpoint changed');
    } else if (reservation)
      await tx.treasuryTransfer.update({
        where: { txHash: pending.hash },
        data: { confirmedAt: new Date() },
      });
  });
  return {
    status: 'FUNDED' as const,
    clubId,
    safeAddress: pending.safe,
    txHash: pending.hash,
    amount: BigInt(pending.amount),
  };
}
