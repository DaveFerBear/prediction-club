import { addDays, differenceInCalendarDays, endOfDay, format, startOfDay, subDays } from 'date-fns';

export type LedgerEntryLike = {
  type: string;
  amount: string;
  createdAt: string;
  predictionRoundId: string | null;
  predictionRound: { status: string; settledAt: string | null } | null;
  isCancellationReversal: boolean;
};

export type ExposurePoint = {
  timestamp: number;
  label: string;
  wallet: number;
  market: number;
};

export const DEFAULT_EXPOSURE_WINDOW_DAYS = 7;
export type ExposureWindow = number | 'all';

type ExposureState = {
  wallet: bigint;
  market: bigint;
};

// A payout is cash received, not principal released. A losing round may have
// no payout at all. Derive each stake's closing event independently.
function exposureChanges(entries: LedgerEntryLike[]) {
  const changes: Array<ExposureState & { date: Date }> = [];
  const rounds = new Map<string, { remaining: bigint; close: Date | null }>();
  for (const entry of entries) {
    const date = new Date(entry.createdAt);
    if (!Number.isFinite(date.getTime())) continue;
    const amount = BigInt(entry.amount);
    const id = entry.predictionRoundId;
    const commit = entry.type === 'COMMIT';
    const stake = amount < 0n ? -amount : amount;
    const market = commit ? stake : id && entry.isCancellationReversal ? -amount : 0n;
    changes.push({ date, wallet: commit ? -stake : amount, market });

    if (!id) continue;
    const round = rounds.get(id) ?? { remaining: 0n, close: null };
    round.remaining += market;
    const settlement = entry.predictionRound?.settledAt;
    if (settlement) {
      round.close = new Date(settlement);
    } else if (entry.type === 'PAYOUT' && (!round.close || date < round.close)) {
      round.close = date;
    } else if (
      !round.close &&
      (entry.predictionRound?.status === 'SETTLED' || entry.predictionRound?.status === 'CANCELLED')
    ) {
      // Legacy closed rounds without timestamps can only be closed as of today.
      round.close = new Date();
    }
    rounds.set(id, round);
  }
  // An unfilled member's refund releases their stake immediately. Only the
  // remaining principal leaves the market on the round's final settlement.
  for (const { close, remaining } of rounds.values()) {
    if (close && remaining > 0n) changes.push({ date: close, wallet: 0n, market: -remaining });
  }
  return changes.sort((a, b) => a.date.getTime() - b.date.getTime());
}

function toExposurePoint(day: Date, state: ExposureState): ExposurePoint {
  const walletNum = Number(state.wallet) / 1_000_000;
  const marketNum = Number(state.market) / 1_000_000;
  return {
    timestamp: day.getTime(),
    label: format(day, 'MMM d'),
    wallet: Math.max(walletNum, 0),
    market: Math.max(marketNum, 0),
  };
}

function parseStartDay(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return startOfDay(parsed);
}

// Compute stacked exposure over a trailing N-day window or full history using true calendar spacing.
export function buildExposureSeries(
  entries: LedgerEntryLike[],
  window: ExposureWindow = DEFAULT_EXPOSURE_WINDOW_DAYS,
  allTimeStartAt?: string | Date | null
): ExposurePoint[] {
  if (!entries || entries.length === 0) return [];
  const sorted = exposureChanges(entries);
  if (sorted.length === 0) return [];

  const today = startOfDay(new Date());
  const earliestDay = startOfDay(sorted[0].date);
  const requestedAllTimeStartDay = parseStartDay(allTimeStartAt);
  const allTimeStartDay =
    requestedAllTimeStartDay && requestedAllTimeStartDay < earliestDay
      ? requestedAllTimeStartDay
      : earliestDay;
  const normalizedWindowDays =
    window === 'all'
      ? Math.max(1, differenceInCalendarDays(today, allTimeStartDay) + 1)
      : Number.isFinite(window)
        ? Math.max(1, Math.floor(window))
        : DEFAULT_EXPOSURE_WINDOW_DAYS;
  const windowStart = window === 'all' ? allTimeStartDay : subDays(today, normalizedWindowDays - 1);
  const windowEnd = endOfDay(today);

  const state: ExposureState = { wallet: 0n, market: 0n };
  let entryIndex = 0;

  // The first point includes all changes preceding the window.
  const points: ExposurePoint[] = [];
  for (let dayOffset = 0; dayOffset < normalizedWindowDays; dayOffset += 1) {
    const day = addDays(windowStart, dayOffset);
    const dayEnd = endOfDay(day);
    const effectiveDayEnd = dayEnd > windowEnd ? windowEnd : dayEnd;

    while (entryIndex < sorted.length && sorted[entryIndex].date <= effectiveDayEnd) {
      state.wallet += sorted[entryIndex].wallet;
      state.market += sorted[entryIndex].market;
      entryIndex += 1;
    }

    points.push(toExposurePoint(day, state));
  }

  return points;
}
