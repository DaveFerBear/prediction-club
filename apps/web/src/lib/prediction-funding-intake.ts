import { isDeepStrictEqual } from 'node:util';
import { prisma } from '@prediction-club/db';
import {
  MAX_SOURCE_AGE_MS,
  predictionId,
  type PredictionSubmission,
} from '@prediction-club/shared/predictions';

// The only destination identifier comes from the authenticated database roster.
// Retries cannot reset a worker decision, change the prediction or extend its lifetime.
export async function enqueuePredictionFunding(
  clubId: string,
  payload: PredictionSubmission,
  marketEnd: string
): Promise<'recorded' | 'expired' | 'conflict'> {
  const id = predictionId(payload);
  const deadline = Math.min(
    Date.parse(payload.source.postedAt) + MAX_SOURCE_AGE_MS,
    Date.parse(marketEnd)
  );
  if (!(deadline > Date.now())) return 'expired';

  const { count } = await prisma.predictionFundingRequest.createMany({
    data: [{ id, clubId, payload, expiresAt: new Date(deadline) }],
    skipDuplicates: true,
  });
  if (count === 1) return 'recorded';
  const prior = await prisma.predictionFundingRequest.findUniqueOrThrow({
    where: { id },
    select: { clubId: true, payload: true },
  });
  return prior.clubId === clubId && isDeepStrictEqual(prior.payload, payload)
    ? 'recorded'
    : 'conflict';
}
