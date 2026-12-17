import { NextRequest } from 'next/server';
import { z } from 'zod';
import { prisma } from '@prediction-club/db';
import { sumLedgerAmounts } from '@prediction-club/shared';
import { ClubController, ClubError } from '@/controllers';
import { effectiveRoundStatus } from '@/lib/round-status';
import { getCurrentUser } from '@/lib/auth';
import { apiResponse, validationError, notFoundError, serverError } from '@/lib/api';

const paramsSchema = z.object({
  slug: z.string().min(1),
});

/**
 * GET /api/clubs/:slug/balance
 * The chart needs amounts and round lifetimes, never account identifiers or receipts.
 */
export async function GET(request: NextRequest, context: { params: unknown }) {
  try {
    const parsed = paramsSchema.safeParse(context.params);

    if (!parsed.success) {
      return validationError(parsed.error.errors[0].message);
    }

    const viewer = await getCurrentUser(request);
    const clubId = await ClubController.getVisibleClubId(parsed.data.slug, viewer?.id ?? null);
    const entries = await prisma.ledgerEntry.findMany({
      where: { clubId },
      orderBy: { createdAt: 'desc' },
      select: {
        amount: true,
        type: true,
        createdAt: true,
        predictionRoundId: true,
        predictionRound: { select: { status: true, settledAt: true } },
        metadata: true,
      },
    });
    const history = entries.map(({ metadata, ...entry }) => ({
      ...entry,
      predictionRound: entry.predictionRound && {
        ...entry.predictionRound,
        status: effectiveRoundStatus(entry.predictionRound),
      },
      isCancellationReversal:
        entry.type === 'ADJUSTMENT' &&
        metadata !== null &&
        typeof metadata === 'object' &&
        !Array.isArray(metadata) &&
        metadata.source === 'prediction-round-cancelled-reversal',
    }));
    return apiResponse({ balance: sumLedgerAmounts(entries), history });
  } catch (error) {
    if (error instanceof ClubError && error.code === 'NOT_FOUND') return notFoundError('Club');
    console.error('Error fetching club balance:', error);
    return serverError();
  }
}
