import { prisma } from '@prediction-club/db';
import { erc20Abi, parseEventLogs, type TransactionReceipt } from 'viem';
import { getPusdTokenAddress } from '@/lib/polymarket';
import type { Prisma } from '@prediction-club/db';
import { sumLedgerAmounts } from '@prediction-club/shared';

export class LedgerController {
  static async createEntries(
    entries: Prisma.LedgerEntryCreateManyInput[],
    tx: Prisma.TransactionClient = prisma
  ) {
    if (entries.length === 0) return;
    await tx.ledgerEntry.createMany({ data: entries });
  }

  static async recordDeposit(input: {
    safeAddress: string;
    clubId: string;
    userId: string;
    amount: string;
    txHash: string;
    receipt: () => Promise<TransactionReceipt>;
    metadata?: Prisma.InputJsonValue;
  }) {
    const { safeAddress, clubId, userId, metadata } = input;
    const amount = BigInt(input.amount);
    const txHash = input.txHash.toLowerCase();
    const token = getPusdTokenAddress()?.toLowerCase();
    if (!token || amount <= 0n || !/^0x[a-f0-9]{64}$/.test(txHash)) {
      throw new LedgerError('INVALID_DEPOSIT', 'Invalid pUSD deposit.');
    }

    // Older rows have random IDs and may use mixed-case hashes. Never silently
    // accept an ambiguous history or replay a transfer for a different wallet.
    async function alreadyRecorded() {
      const rows = await prisma.ledgerEntry.findMany({
        where: { type: 'DEPOSIT', txHash: { equals: txHash, mode: 'insensitive' } },
        select: { clubId: true, userId: true, safeAddress: true, asset: true, amount: true },
        take: 2,
      });
      const [row] = rows;
      if (!row) return false;
      if (
        rows.length > 1 ||
        row.clubId !== clubId ||
        row.userId !== userId ||
        row.safeAddress.toLowerCase() !== safeAddress.toLowerCase() ||
        row.asset !== 'pUSD' ||
        BigInt(row.amount) !== amount
      ) {
        throw new LedgerError('DEPOSIT_CONFLICT', 'This transfer does not match the deposit.');
      }
      return true;
    }

    if (await alreadyRecorded()) return { duplicate: true };
    const receipt = await input.receipt();
    if (receipt.transactionHash.toLowerCase() !== txHash) {
      throw new LedgerError('INVALID_RECEIPT', 'Unexpected transaction receipt.');
    }
    if (receipt.status === 'reverted') {
      throw new LedgerError('DEPOSIT_REVERTED', 'The transfer reverted on Polygon.');
    }
    const transfers = parseEventLogs({
      abi: erc20Abi,
      eventName: 'Transfer',
      logs: receipt.logs.filter((log) => !log.removed && log.address.toLowerCase() === token),
    });
    const matched = transfers.some(
      ({ args }) =>
        args.to.toLowerCase() === safeAddress.toLowerCase() &&
        args.from.toLowerCase() === receipt.from.toLowerCase() &&
        args.value === amount
    );
    if (receipt.status !== 'success' || receipt.to?.toLowerCase() !== token || !matched) {
      throw new LedgerError('INVALID_RECEIPT', 'No matching pUSD transfer to this Safe.');
    }

    // Direct pUSD transfers have one credit per hash. Both the web and agent
    // writers use the same primary key, so concurrent inserts cannot both win.
    const { count } = await prisma.ledgerEntry.createMany({
      data: [
        {
          id: `deposit:${txHash}`,
          safeAddress,
          clubId,
          userId,
          type: 'DEPOSIT',
          amount: amount.toString(),
          asset: 'pUSD',
          txHash,
          metadata,
        },
      ],
      skipDuplicates: true,
    });
    if (count === 1) return { duplicate: false };
    if (await alreadyRecorded()) return { duplicate: true };
    throw new LedgerError('DEPOSIT_CONFLICT', 'Could not reconcile the deposit.');
  }

  static async getUserLedgerHistory(input: { userId: string; clubId?: string }) {
    const { userId, clubId } = input;
    return prisma.ledgerEntry.findMany({
      where: {
        userId,
        ...(clubId ? { clubId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      include: {
        predictionRound: true,
        club: true,
      },
    });
  }

  static async getClubLedgerHistory(input: { clubId: string }) {
    return prisma.ledgerEntry.findMany({
      where: { clubId: input.clubId },
      orderBy: { createdAt: 'desc' },
      include: {
        predictionRound: true,
        club: true,
      },
    });
  }

  static async getUserClubBalance(input: { userId: string; clubId: string }) {
    const { userId, clubId } = input;
    const entries = await prisma.ledgerEntry.findMany({
      where: { userId, clubId },
      select: { amount: true },
    });
    return sumLedgerAmounts(entries);
  }

  static async getUserNetBalance(input: { userId: string }) {
    const entries = await prisma.ledgerEntry.findMany({
      where: { userId: input.userId },
      select: { amount: true },
    });
    return sumLedgerAmounts(entries);
  }

  static async getClubActiveCommitVolume(input: { clubId: string }) {
    const entries = await prisma.ledgerEntry.findMany({
      where: {
        clubId: input.clubId,
        type: 'COMMIT',
        predictionRound: {
          status: { in: ['PENDING', 'COMMITTED', 'RESOLVED'] },
        },
      },
      select: { amount: true },
    });
    const total = entries.reduce((sum, entry) => {
      const value = BigInt(entry.amount);
      return sum + (value < 0n ? -value : value);
    }, 0n);
    return total.toString();
  }

  static async getClubsActiveCommitVolume(input: { clubIds: string[] }) {
    if (input.clubIds.length === 0) return new Map<string, string>();
    const entries = await prisma.ledgerEntry.findMany({
      where: {
        clubId: { in: input.clubIds },
        type: 'COMMIT',
        predictionRound: {
          status: { in: ['PENDING', 'COMMITTED', 'RESOLVED'] },
        },
      },
      select: { clubId: true, amount: true },
    });
    const totals = new Map<string, bigint>();
    for (const entry of entries) {
      const value = BigInt(entry.amount);
      const next = (totals.get(entry.clubId) ?? 0n) + (value < 0n ? -value : value);
      totals.set(entry.clubId, next);
    }
    return new Map<string, string>(
      Array.from(totals.entries()).map(([clubId, total]) => [clubId, total.toString()])
    );
  }

  static async getClubsAllTimeCommitVolume(input: { clubIds: string[] }) {
    if (input.clubIds.length === 0) return new Map<string, string>();
    const entries = await prisma.ledgerEntry.findMany({
      where: {
        clubId: { in: input.clubIds },
        type: 'COMMIT',
        // A cancelled order was never filled. Its reversal is a refund, not volume.
        predictionRound: { isNot: { status: 'CANCELLED' } },
      },
      select: { clubId: true, amount: true },
    });
    const totals = new Map<string, bigint>();
    for (const entry of entries) {
      const value = BigInt(entry.amount);
      const next = (totals.get(entry.clubId) ?? 0n) + (value < 0n ? -value : value);
      totals.set(entry.clubId, next);
    }
    return new Map<string, string>(
      Array.from(totals.entries()).map(([clubId, total]) => [clubId, total.toString()])
    );
  }
}

export class LedgerError extends Error {
  constructor(
    public code: string,
    message: string
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}
