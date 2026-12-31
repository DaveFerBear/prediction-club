import { prisma } from '@prediction-club/db';
import {
  isXAccountRoster,
  loadClubs,
  marketSnapshot,
  MAX_SOURCE_AGE_MS,
  predictionId,
  predictionSchema,
  rulesDigest,
} from '@prediction-club/shared/predictions';
import { GammaController } from '@/controllers/GammaController';
import {
  apiError,
  apiResponse,
  forbiddenError,
  unauthorizedError,
  validationError,
} from '@/lib/api';
import { predictorAuth, readPredictionBody } from '@/lib/internal-predictions';
import { enqueuePredictionFunding } from '@/lib/prediction-funding-intake';

async function authorizedAuthor(clubSlug: string, authorId: string) {
  const raw = process.env.PREDICTOR_CLUBS_JSON;
  if (isXAccountRoster(raw)) {
    // Check the current relationship even if the worker is using an older poll schedule.
    const account = await prisma.xAccount.findUnique({
      where: { authorId, status: { in: ['ACTIVE', 'DORMANT'] }, club: { slug: clubSlug } },
      select: { handle: true, clubId: true },
    });
    if (!account?.clubId) return null;
    return { handle: account.handle, clubId: account.clubId, matching: 'standard' as const };
  }
  const club = loadClubs(raw).find((entry) => entry.clubSlug === clubSlug);
  const account = club?.accounts.find((entry) => entry.authorId === authorId);
  return club && account && { handle: account.handle, clubId: null, matching: club.matching };
}

// Optional intake is a request for independent review by the treasury worker.
// This endpoint never authorizes a transfer, creates a round or reserves funds.
export async function POST(request: Request) {
  const auth = predictorAuth(request.headers.get('authorization'));
  if (auth === 'unconfigured') {
    return apiError('PREDICTOR_UNAVAILABLE', 'Predictor authentication is not configured.', 503);
  }
  if (auth !== 'authorized') return unauthorizedError();

  const parsed = predictionSchema.safeParse(await readPredictionBody(request));
  if (!parsed.success) return validationError('Invalid prediction request.');
  const prediction = parsed.data;
  const { clubSlug, source, marketId, outcome, matchKind } = prediction;

  let author;
  try {
    author = await authorizedAuthor(clubSlug, source.authorId);
  } catch {
    return apiError('PREDICTOR_UNAVAILABLE', 'The Predictor club roster is unavailable.', 503);
  }
  if (!author || author.handle.toLowerCase() !== source.handle.toLowerCase()) {
    return forbiddenError('The club or source account is not authorized.');
  }
  if (author.matching === 'strict' && matchKind !== 'direct') {
    return apiError('MATCH_POLICY', 'This club requires a direct match.', 422);
  }
  const age = Date.now() - Date.parse(source.postedAt);
  if (!Number.isFinite(age) || age < -60_000 || age > MAX_SOURCE_AGE_MS) {
    return apiError('STALE_SOURCE', 'The post is outside the allowed time window.', 422);
  }

  let rawMarket: unknown;
  try {
    rawMarket = await GammaController.getMarket(marketId);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Gamma API error (404):')) {
      return apiError('INELIGIBLE_MARKET', 'The market was not found.', 422);
    }
    return apiError('MARKET_UNAVAILABLE', 'Could not refresh the market.', 503);
  }
  const market = marketSnapshot(rawMarket, source.postedAt);
  if (!market || market.id !== marketId) {
    return apiError('INELIGIBLE_MARKET', 'The market is not eligible for this post.', 422);
  }
  if (rulesDigest(market) !== prediction.rulesDigest) {
    return apiError('RULES_CHANGED', 'The market terms have changed. Revalidate the match.', 409);
  }
  if (!market.outcomes.includes(outcome)) {
    return apiError('INVALID_OUTCOME', 'The outcome does not match a market label.', 422);
  }

  if (author.clubId && process.env.PREDICTOR_FUNDING_QUEUE_ENABLED === 'true') {
    try {
      const intake = await enqueuePredictionFunding(author.clubId, prediction, market.end);
      if (intake === 'expired') {
        return apiError('PREDICTION_EXPIRED', 'The prediction has expired.', 422);
      }
      if (intake === 'conflict') {
        return apiError('PREDICTION_CONFLICT', 'The prediction ID is already in use.', 409);
      }
    } catch {
      return apiError('PREDICTOR_UNAVAILABLE', 'Prediction intake is unavailable.', 503);
    }
  }

  const result = { predictionId: predictionId(prediction), status: 'LOGGED' as const };
  // Replays can produce multiple lines. Consumers deduplicate by the stable prediction ID.
  console.info(
    JSON.stringify({
      event: 'predictor.prediction',
      loggedAt: new Date().toISOString(),
      ...result,
      ...prediction,
      sourceUrl: `https://x.com/${author.handle}/status/${source.postId}`,
      marketQuestion: market.question,
      marketEnd: market.end,
    })
  );
  return apiResponse(result);
}
