import { NextRequest } from 'next/server';
import { z } from 'zod';
import { apiResponse, validationError, serverError } from '@/lib/api';
import { fetchPriceHistory } from '@/lib/polymarket-history';

const paramsSchema = z.object({
  tokenId: z.string().regex(/^\d+$/),
  interval: z.enum(['max', 'all', '1m', '1w', '1d', '6h', '1h']).default('max'),
  fidelity: z.coerce.number().int().positive().max(1440).optional(),
});

export type { PriceHistoryPoint } from '@/lib/polymarket-history';

/**
 * GET /api/polymarket/prices-history
 * Keep the chart's point format stable across Data API revisions.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const parsed = paramsSchema.safeParse({
      tokenId: searchParams.get('tokenId'),
      interval: searchParams.get('interval') ?? undefined,
      fidelity: searchParams.get('fidelity') ?? undefined,
    });

    if (!parsed.success) {
      return validationError(parsed.error.errors[0].message);
    }

    const { tokenId, interval, fidelity } = parsed.data;
    const history = await fetchPriceHistory(tokenId, interval, fidelity);
    return apiResponse({ history });
  } catch (error) {
    console.error('Error fetching Polymarket price history:', error);
    return serverError();
  }
}
