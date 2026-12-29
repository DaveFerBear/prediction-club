import { z } from 'zod';
import { priorStart, snapshotAt } from './x-account-bootstrap';
export { initialMatches, snapshotAt } from './x-account-bootstrap';

const day = 86_400_000;
const authorId = z.string().regex(/^[1-9]\d{0,29}$/);
const stats = z
  .object({
    authorId,
    count: z.number().int().positive().max(100_000),
    lastPredictionAt: z.string().datetime(),
  })
  .strict();

// Only activity crosses this boundary. The worker cannot change identity, club,
// manual overrides or the authorization status of a disabled account.
export const priorityReport = z
  .object({
    asOf: z.string().datetime(),
    startedAt: z.string().datetime(),
    stats: z.array(stats).max(2000),
    reactivated: z.array(authorId).max(2000),
  })
  .strict()
  .refine(({ asOf, startedAt, stats, reactivated }) => {
    const end = Date.parse(asOf);
    return (
      Date.parse(startedAt) <= end &&
      new Set(stats.map((s) => s.authorId)).size === stats.length &&
      new Set(reactivated).size === reactivated.length &&
      stats.every(
        (s) =>
          Date.parse(s.lastPredictionAt) <= end && Date.parse(s.lastPredictionAt) > end - 30 * day
      )
    );
  });
export type PriorityReport = z.infer<typeof priorityReport>;

type Account = {
  handle: string;
  authorId: string | null;
  status: 'ACTIVE' | 'DORMANT' | 'DISABLED';
  historicalMatches: number;
  historicalFastMatches: number;
  postsPerDay: number;
  pollOverrideMinutes: number | null;
};

// One ranking function for the initial seed and subsequent daily reports.
// The historical rate only fills the part of the first month without live data.
export function rankAccounts(accounts: Account[], report: PriorityReport) {
  const end = Date.parse(report.asOf);
  const start = Date.parse(report.startedAt);
  // A gap between the imported receipts and rollout is not live observation time.
  const bootstrapMs = Math.max(
    0,
    Math.min(start, snapshotAt) - Math.max(priorStart, end - 30 * day)
  );
  const unobserved = Math.max(0, 30 - (end - start + bootstrapMs) / day);
  const latest = new Map(report.stats.map((s) => [s.authorId, s]));
  const awake = new Set(report.reactivated);
  const enabled = accounts.flatMap((a) => {
    const { authorId, status } = a;
    if (!authorId || status === 'DISABLED') return [];
    const stat = latest.get(authorId);
    const predictionVelocity = (stat?.count ?? 0) + (a.historicalMatches * unobserved) / 90;
    const dormant = status === 'DORMANT' && !awake.has(authorId) && !stat;
    return [{ ...a, authorId, stat, dormant, predictionVelocity }];
  });
  enabled.sort(
    (a, b) =>
      b.predictionVelocity - a.predictionVelocity ||
      b.historicalFastMatches - a.historicalFastMatches ||
      b.postsPerDay - a.postsPerDay ||
      a.handle.toLowerCase().localeCompare(b.handle.toLowerCase(), 'en')
  );

  // Reserve the explicit overrides first. At 1,000 accounts, 10 / 20 min and
  // 48 / 40 min leave room in each 30-read tick for the normal and daily feeds.
  let fast = 10 - enabled.filter((a) => a.pollOverrideMinutes === 20).length;
  let priority = 48 - enabled.filter((a) => a.pollOverrideMinutes === 40).length;
  return enabled.map((a) => {
    let pollMinutes = a.dormant ? 1440 : 240;
    if (!a.dormant && a.pollOverrideMinutes === null) {
      if (a.predictionVelocity > 0 && fast > 0) {
        pollMinutes = 20;
        fast--;
      } else if (
        priority > 0 &&
        (a.stat || (unobserved > 0 && a.historicalMatches >= 3) || a.postsPerDay >= 10)
      ) {
        pollMinutes = 40;
        priority--;
      }
    }
    return {
      authorId: a.authorId,
      predictionVelocity: a.predictionVelocity,
      pollMinutes,
      reactivate: a.status === 'DORMANT' && !a.dormant,
      lastPredictionAt: a.stat?.lastPredictionAt ?? null,
    };
  });
}

export type MatchHistory = {
  matches: { authorId: string; marketId: string; postedAt: number }[];
};

// Keep a source's first call on each market, including across clubs, retries
// and the initial imported receipts. Later mentions do not restart the clock.
export function retainMatches(history: MatchHistory, now: number) {
  const first = new Map<string, MatchHistory['matches'][number]>();
  for (const match of history.matches) {
    if (match.postedAt <= now - 30 * day) continue;
    const key = match.authorId + ':' + match.marketId;
    const prior = first.get(key);
    if (!prior || match.postedAt < prior.postedAt) first.set(key, match);
  }
  history.matches = [...first.values()];
}

export function priorityStats(history: MatchHistory, now: number) {
  retainMatches(history, now);
  const totals = new Map<string, { count: number; latest: number }>();
  for (const { authorId, postedAt } of history.matches) {
    if (postedAt > now) continue;
    const prior = totals.get(authorId);
    totals.set(authorId, {
      count: (prior?.count ?? 0) + 1,
      latest: Math.max(prior?.latest ?? 0, postedAt),
    });
  }
  return [...totals].map(([authorId, { count, latest }]) => ({
    authorId,
    count,
    lastPredictionAt: new Date(latest).toISOString(),
  }));
}
