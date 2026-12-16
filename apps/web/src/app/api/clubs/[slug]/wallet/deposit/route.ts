import { NextRequest } from 'next/server';
import { encodeFunctionData, erc20Abi } from 'viem';
import { z } from 'zod';
import { ClubController, ClubError, LedgerController, LedgerError } from '@/controllers';
import {
  apiError,
  apiResponse,
  forbiddenError,
  notFoundError,
  serverError,
  unauthorizedError,
  validationError,
} from '@/lib/api';
import { AuthError, requireAuth } from '@/lib/auth';
import {
  POLYMARKET_CHAIN_ID,
  createPolymarketPublicClient,
  getPusdTokenAddress,
} from '@/lib/polymarket';
import { prisma } from '@prediction-club/db';

const txHashPattern = /^0x[a-fA-F0-9]{64}$/;
const addressPattern = /^0x[a-fA-F0-9]{40}$/;
const amountPattern = /^\d+$/;

const depositSchema = z.object({
  amount: z
    .string()
    .max(78)
    .regex(amountPattern)
    .refine((value) => BigInt(value) > 0n, 'Amount must be greater than zero'),
  txHash: z.string().regex(txHashPattern),
});

async function readDepositReceipt(txHash: string, amount: string, safe: string) {
  if (!addressPattern.test(safe)) {
    throw new LedgerError('INVALID_DEPOSIT', 'Invalid club wallet address.');
  }
  const client = createPolymarketPublicClient();
  const hash = txHash as `0x${string}`;
  const [transaction, receipt] = await Promise.all([
    client.getTransaction({ hash }),
    client.getTransactionReceipt({ hash }),
  ]);
  const expected = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [safe as `0x${string}`, BigInt(amount)],
  });
  if (
    transaction.hash.toLowerCase() !== hash.toLowerCase() ||
    transaction.to?.toLowerCase() !== getPusdTokenAddress()?.toLowerCase() ||
    transaction.input.toLowerCase() !== expected.toLowerCase()
  ) {
    throw new LedgerError('INVALID_DEPOSIT', 'Expected a direct pUSD transfer to this Safe.');
  }
  return receipt;
}

export async function POST(request: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const user = await requireAuth(request);
    const club = await ClubController.getBySlug(params.slug);
    const member = club.members.find((clubMember) => clubMember.userId === user.id);
    if (!member || member.status !== 'ACTIVE') {
      return forbiddenError('You must be an active member to deposit');
    }

    const body = await request.json();
    const parsed = depositSchema.safeParse(body);
    if (!parsed.success) {
      return validationError(parsed.error.errors[0]?.message ?? 'Invalid deposit payload');
    }

    const wallet = await prisma.clubWallet.findUnique({
      where: {
        userId_clubId: {
          userId: user.id,
          clubId: club.id,
        },
      },
      select: {
        id: true,
        polymarketSafeAddress: true,
        provisioningStatus: true,
        isDisabled: true,
      },
    });
    if (!wallet) {
      return apiError('WALLET_NOT_FOUND', 'Initialize your club wallet before depositing', 400);
    }
    if (wallet.isDisabled) {
      return apiError('WALLET_DISABLED', 'Club wallet is disabled', 400);
    }
    if (!wallet.polymarketSafeAddress || wallet.provisioningStatus !== 'READY') {
      return apiError(
        'WALLET_NOT_READY',
        'Club wallet provisioning is not complete. Re-initialize wallet and retry.',
        400
      );
    }

    const safeAddress = wallet.polymarketSafeAddress;
    const { txHash, amount } = parsed.data;
    const { duplicate } = await LedgerController.recordDeposit({
      safeAddress,
      clubId: club.id,
      userId: user.id,
      amount,
      txHash,
      receipt: () => readDepositReceipt(txHash, amount, safeAddress),
      metadata: { source: 'club-wallet-deposit', chainId: POLYMARKET_CHAIN_ID },
    });

    return apiResponse({ txHash, recorded: true, duplicate });
  } catch (error) {
    if (error instanceof LedgerError) {
      return apiError(error.code, error.message, error.code === 'DEPOSIT_CONFLICT' ? 409 : 422);
    }
    if (error instanceof AuthError) {
      return unauthorizedError(error.message);
    }
    if (error instanceof ClubError) {
      return notFoundError('Club');
    }
    if (error instanceof z.ZodError) {
      return validationError(error.errors[0]?.message ?? 'Invalid deposit payload');
    }
    console.error('Error recording club deposit');
    return serverError();
  }
}
