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
  const closed = new Map<string, Date>();
  for (const entry of entries) {
    const id = entry.predictionRoundId;
    if (!id || (entry.type !== 'PAYOUT' && !entry.isCancellationReversal)) continue;
    const date = new Date(entry.createdAt);
    const previous = closed.get(id);
    if (Number.isFinite(date.getTime()) && (!previous || date < previous)) closed.set(id, date);
  }

  for (const entry of entries) {
    const date = new Date(entry.createdAt);
    if (!Number.isFinite(date.getTime())) continue;
    const amount = BigInt(entry.amount);
    if (entry.type !== 'COMMIT') {
      changes.push({ date, wallet: amount, market: 0n });
      continue;
    }

    const stake = amount < 0n ? -amount : amount;
    changes.push({ date, wallet: -stake, market: stake });
    const round = entry.predictionRound;
    const end = round?.settledAt
      ? new Date(round.settledAt)
      : entry.predictionRoundId && closed.get(entry.predictionRoundId);
    if (end && Number.isFinite(end.getTime())) {
      changes.push({ date: end < date ? date : end, wallet: 0n, market: -stake });
    } else if (round?.status === 'SETTLED' || round?.status === 'CANCELLED') {
      // Legacy closed rounds without timestamps can only be closed as of today.
      changes.push({ date: new Date(), wallet: 0n, market: -stake });
    }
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
