import {
  zeroHash,
  type Hex,
  type PublicClient,
  type Transport,
  type TransactionReceipt,
} from 'viem';
import { polygon } from 'viem/chains';

type ReceiptReader = Pick<
  PublicClient<Transport, typeof polygon>,
  'getChainId' | 'getBlock' | 'getTransactionReceipt'
>;

export function validHash(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value) && value !== zeroHash;
}

// A mined transaction may still disappear. Verify the chain, the finalized
// height and the canonical block at the exact height returned in the receipt.
export async function finalizedReceipt(
  client: ReceiptReader,
  hash: Hex,
  expectedStatus: TransactionReceipt['status'] = 'success'
): Promise<TransactionReceipt> {
  if (!validHash(hash)) throw new Error('Invalid transaction hash');
  const [chainId, finalized, receipt] = await Promise.all([
    client.getChainId(),
    client.getBlock({ blockTag: 'finalized' }),
    client.getTransactionReceipt({ hash }),
  ]);
  if (
    chainId !== polygon.id ||
    !validHash(finalized.hash) ||
    finalized.number == null ||
    receipt.blockNumber == null ||
    receipt.blockNumber < 0n ||
    receipt.blockNumber > finalized.number ||
    !validHash(receipt.blockHash) ||
    receipt.transactionHash.toLowerCase() !== hash.toLowerCase() ||
    receipt.status !== expectedStatus
  )
    throw new Error(
      expectedStatus === 'success'
        ? 'Transaction has no successful finalized Polygon receipt'
        : 'Transaction has no finalized Polygon revert'
    );

  const block =
    finalized.number === receipt.blockNumber
      ? finalized
      : await client.getBlock({ blockNumber: receipt.blockNumber });
  if (
    block.number !== receipt.blockNumber ||
    block.hash !== receipt.blockHash ||
    receipt.logs.some(
      (log) =>
        log.removed ||
        log.transactionHash !== receipt.transactionHash ||
        log.blockNumber !== receipt.blockNumber ||
        log.blockHash !== receipt.blockHash ||
        !Number.isSafeInteger(log.logIndex) ||
        log.logIndex < 0
    ) ||
    new Set(receipt.logs.map((log) => log.logIndex)).size !== receipt.logs.length
  )
    throw new Error('Transaction receipt or logs conflict with the finalized block');
  return receipt;
}
