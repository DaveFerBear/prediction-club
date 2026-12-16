import { NextRequest } from 'next/server';
import { prisma } from '@prediction-club/db';
import { sumLedgerAmounts } from '@prediction-club/shared';
import { apiResponse, unauthorizedError, serverError } from '@/lib/api';
import { requireAuth, AuthError } from '@/lib/auth';

/**
 * GET /api/user/balance
 * Keep access to personal transactions after leaving a club, without live club or round data.
 */
export async function GET(request: NextRequest) {
  try {
    const user = await requireAuth(request);

    const history = await prisma.ledgerEntry.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      select: { id: true, type: true, amount: true, asset: true, createdAt: true },
    });
    return apiResponse({ balance: sumLedgerAmounts(history), history });
  } catch (error) {
    if (error instanceof AuthError) {
      return unauthorizedError(error.message);
    }
    console.error('Error fetching user balance:', error);
    return serverError();
  }
}

