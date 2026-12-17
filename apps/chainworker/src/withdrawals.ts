import { prisma, type Prisma } from '@prediction-club/db';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  createPublicClient,
  decodeEventLog,
  erc20Abi,
  http,
  isAddress,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  toEventSelector,
  zeroHash,
  type Address,
  type Log,
} from 'viem';
import { polygon } from 'viem/chains';
import { failureSummary } from './worker-state';

const walletSelect = { userId: true, clubId: true, polymarketSafeAddress: true } as const;
type Request = Prisma.WithdrawalGetPayload<{
  include: { clubWallet: { select: typeof walletSelect } };
}>;

function polygonReader() {
  const url = process.env.POLYGON_RPC_URL || process.env.NEXT_PUBLIC_POLYGON_RPC_URL;
  return createPublicClient({
    chain: polygon,
    transport: http(url, { retryCount: 0, timeout: 5000 }),
  });
}
type Reader = ReturnType<typeof polygonReader>;

const nonceAbi = parseAbi(['function nonce() view returns (uint256)']);
const execution = parseAbi([
  'event ExecutionSuccess(bytes32 txHash, uint256 payment)',
  'event ExecutionFailure(bytes32 txHash, uint256 payment)',
]);
const indexedExecution = parseAbi([
  'event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)',
  'event ExecutionFailure(bytes32 indexed txHash, uint256 payment)',
]);
const validHash = (value: string) => /^0x[0-9a-f]{64}$/i.test(value) && value !== zeroHash;
const selectors = new Set(execution.map((event) => toEventSelector(event)));

// Both Safe versions emit the same signature. The hash is in the first data
// word on older Safes and in the second topic on newer ones.
function executions(safe: Address, logs: Log<bigint, number, false>[]) {
  return logs.flatMap((log) => {
    if (!isAddressEqual(log.address, safe) || !log.topics[0] || !selectors.has(log.topics[0]))
      return [];
    if (log.removed || log.topics.length > 2) throw new Error('Invalid Safe event');
    const indexed = log.topics.length === 2;
    if (log.data.length !== (indexed ? 66 : 130)) throw new Error('Invalid Safe event data');
    const { args, eventName } = decodeEventLog({
      abi: indexed ? indexedExecution : execution,
      topics: log.topics,
      data: log.data,
    });
    return [{ log, id: args.txHash.toLowerCase(), success: eventName === 'ExecutionSuccess' }];
  });
}

type Execution = ReturnType<typeof executions>[number];

async function verifiedReceipt(reader: Reader, safe: Address, event: Execution) {
  const { transactionHash: hash, blockNumber, blockHash } = event.log;
  if (!validHash(hash) || !validHash(blockHash)) throw new Error('Missing execution identity');
  const [receipt, block] = await Promise.all([
    reader.getTransactionReceipt({ hash }),
    reader.getBlock({ blockNumber }),
  ]);
  if (
    block.hash !== blockHash ||
    block.number !== blockNumber ||
    receipt.blockHash !== blockHash ||
    receipt.blockNumber !== blockNumber ||
    receipt.transactionHash !== hash ||
    receipt.status !== 'success' ||
    receipt.logs.some(
      (l) =>
        l.removed ||
        l.transactionHash !== hash ||
        l.blockHash !== blockHash ||
        l.blockNumber !== blockNumber
    )
  )
    throw new Error('Withdrawal receipt does not match the finalized block');
  const events = executions(safe, receipt.logs);
  if (
    events.length !== 1 ||
    events[0].id !== event.id ||
    events[0].success !== event.success ||
    events[0].log.logIndex !== event.log.logIndex
  )
    throw new Error('Conflicting Safe execution');
  return receipt;
}

async function observe(reader: Reader, row: Request, finalized: bigint) {
  const { safeAddress: safe, fromBlock, destination, clubWallet, asset } = row;
  const ledgerAddress = clubWallet.polymarketSafeAddress;
  const token = asset === 'pUSD' ? contracts.pUsd : asset === 'USDC.e' ? contracts.usdcE : null;
  if (
    !token ||
    !isAddress(safe) ||
    !isAddress(destination) ||
    !ledgerAddress ||
    safe.toLowerCase() !== ledgerAddress.toLowerCase() ||
    isAddressEqual(safe, destination) ||
    !validHash(row.id) ||
    !/^[1-9]\d*$/.test(row.amount) ||
    !/^(0|[1-9]\d*)$/.test(row.nonce) ||
    fromBlock < 0n
  )
    throw new Error('Invalid withdrawal intent');
  if (fromBlock > finalized) return;
  const pending = { id: row.id, status: 'PENDING', fromBlock } as const;
  const id = row.id.toLowerCase();
  // Never jump over a missed receipt after downtime, even if the relay did not
  // return an ID. Scan one bounded, inclusive window per poll.
  const toBlock = finalized - fromBlock < 1000n ? finalized : fromBlock + 999n;
  const logs = await reader.getLogs({ address: safe, fromBlock, toBlock });
  const events = executions(safe, logs);
  if (events.some(({ log }) => log.blockNumber < fromBlock || log.blockNumber > toBlock))
    throw new Error('Unexpected execution block');
  const matches = events.filter((event) => event.id === id);
  if (matches.length > 1) throw new Error('Duplicate Safe execution');
  if (matches.length === 0) {
    const nonceAt = (blockNumber: bigint) =>
      reader.readContract({ address: safe, abi: nonceAbi, functionName: 'nonce', blockNumber });
    const end = await nonceAt(toBlock);
    const nonce = BigInt(row.nonce);
    if (end <= nonce) {
      // The Safe still has not consumed this nonce. Moving the scan cursor is safe.
      await prisma.withdrawal.updateMany({ where: pending, data: { fromBlock: toBlock + 1n } });
      return;
    }
    // A missing log is not a failure. Prove another execution took the nonce
    // using a complete, ordered sequence of Safe events between nonce reads.
    if (!events.length || !fromBlock) throw new Error('Missing Safe execution');
    const start = await nonceAt(fromBlock - 1n);
    if (
      start > nonce ||
      BigInt(events.length) !== end - start ||
      new Set(events.map(({ id }) => id)).size !== events.length
    )
      throw new Error('Cannot identify replacement execution');
    const sorted = events.sort(
      (a, b) => Number(a.log.blockNumber - b.log.blockNumber) || a.log.logIndex - b.log.logIndex
    );
    await verifiedReceipt(reader, safe, sorted[Number(nonce - start)]);
    await prisma.withdrawal.updateMany({ where: pending, data: { status: 'FAILED' } });
    return;
  }

  const event = matches[0];
  const receipt = await verifiedReceipt(reader, safe, event);
  const outgoing = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: receipt.logs.filter((l) => isAddressEqual(l.address, token)),
    args: { from: safe },
  });
  const txHash = receipt.transactionHash.toLowerCase();
  if (!event.success) {
    if (outgoing.length) throw new Error('Conflicting failed withdrawal');
    await prisma.withdrawal.updateMany({ where: pending, data: { status: 'FAILED', txHash } });
    return;
  }
  if (
    outgoing.length !== 1 ||
    !isAddressEqual(outgoing[0].args.to, destination) ||
    outgoing[0].args.value !== BigInt(row.amount)
  )
    throw new Error('Unexpected withdrawal transfer');

  // Compare-and-set the request and debit the ledger in the same transaction.
  // Withdrawal.txHash is unique even across different wallets and requests.
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.withdrawal.updateMany({
      where: pending,
      data: { status: 'CONFIRMED', txHash },
    });
    if (!count) return;
    const reused = await tx.ledgerEntry.findFirst({
      where: { type: 'WITHDRAW', txHash: { equals: txHash, mode: 'insensitive' } },
      select: { id: true },
    });
    if (reused) throw new Error('Withdrawal receipt already recorded');
    await tx.ledgerEntry.create({
      data: {
        id: 'withdrawal:' + id,
        clubId: clubWallet.clubId,
        userId: clubWallet.userId,
        clubWalletId: row.clubWalletId,
        safeAddress: ledgerAddress,
        type: 'WITHDRAW',
        amount: '-' + row.amount,
        asset,
        txHash,
      },
    });
  });
}

export async function reconcileWithdrawals(batchSize: number): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1)
    throw new Error('Invalid withdrawal batch size');
  const pending = await prisma.withdrawal.findMany({
    where: { status: 'PENDING' },
    include: { clubWallet: { select: walletSelect } },
    orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    take: batchSize,
  });
  if (!pending.length) return 0;
  const reader = polygonReader();
  const [chainId, finalized] = await Promise.all([
    reader.getChainId(),
    reader.getBlock({ blockTag: 'finalized' }),
  ]);
  if (
    chainId !== polygon.id ||
    !finalized.hash ||
    !validHash(finalized.hash) ||
    finalized.number == null
  )
    throw new Error('Cannot verify Polygon finality');

  let failures = 0;
  for (let i = 0; i < pending.length; i += 4) {
    await Promise.all(
      pending.slice(i, i + 4).map(async (row) => {
        try {
          // Even a repeatedly failing request must move behind the rest of the queue.
          const { count } = await prisma.withdrawal.updateMany({
            where: { id: row.id, updatedAt: row.updatedAt, status: 'PENDING' },
            data: { updatedAt: new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)) },
          });
          if (count) await observe(reader, row, finalized.number);
        } catch (error) {
          failures++;
          console.error('[chainworker] Withdrawal pending reconciliation:', failureSummary(error));
        }
      })
    );
  }
  return failures;
}
