import {
  predictionId,
  type PredictorClub,
  type PredictionSubmission,
} from '@prediction-club/shared/predictions';

export type Receipt = { kind: 'logged' } | { kind: 'skip' | 'retry'; reason: string };

export function submissionUrl(origin: string) {
  const url = new URL(origin);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid Predictor web origin');
  }
  return new URL('/api/internal/predictions', url);
}

export function createSubmitter(origin: string, token: string, signal: AbortSignal) {
  const url = submissionUrl(origin);
  if (!/^[!-~]{32,512}$/.test(token)) throw new Error('Invalid submission credential');

  return async (prediction: PredictionSubmission): Promise<Receipt> => {
    try {
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(prediction),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
      const result = await response.json().catch(() => null);
      if (
        response.status === 200 &&
        result?.success === true &&
        result.data?.status === 'LOGGED' &&
        result.data.predictionId === predictionId(prediction)
      )
        return { kind: 'logged' };
      const code = result?.error?.code;
      const reason =
        typeof code === 'string' && /^[A-Z_]{1,60}$/.test(code) ? code : 'HTTP_' + response.status;
      // Preserve a frozen submission through credential/configuration outages.
      return { kind: [400, 409, 422].includes(response.status) ? 'skip' : 'retry', reason };
    } catch {
      return { kind: 'retry', reason: 'WEB_UNAVAILABLE' };
    }
  };
}

// Web checks club membership before source age and rejects stale posts before
// reading a market or logging. Sample the last club so a pilot-only deployment
// cannot accidentally accept the full worker's startup check.
export function rosterProbe(clubs: PredictorClub[]): PredictionSubmission {
  const club = clubs.at(-1)!;
  return {
    clubSlug: club.clubSlug,
    source: { ...club.accounts[0], postId: '1', postedAt: '2010-01-01T00:00:00Z' },
    marketId: '1',
    outcome: 'Yes',
    rulesDigest: '0'.repeat(64),
    forecast: 'Deployment check',
    rationale: 'Expired configuration probe',
    matchKind: 'direct',
  };
}
