import { retainMatches, type PredictionSubmission } from '@prediction-club/shared/predictions';
import type { PriorityHistory, State } from './state';

const minute = 60_000;
export const POLL_MS = 5 * minute;

// A promotion must take effect within the new interval, even for checkpoints
// written before pollMinutes existed. Keep overdue reads and retry deadlines.
export function schedule(
  cursor: State['accounts'][string],
  minutes: number,
  index: number,
  now: number
) {
  const interval = minutes * minute;
  const slot = now + ((index % (interval / POLL_MS)) + 1) * POLL_MS;
  if (cursor.nextPoll === undefined || cursor.nextPoll > now + interval) {
    cursor.nextPoll = slot;
  } else if (cursor.nextPoll > now && cursor.pollMinutes && minutes > cursor.pollMinutes) {
    // Spread demotions without pushing the next read past the new interval
    // measured from the latest scan, especially when moving to daily checks.
    const deadline = (cursor.pending ?? cursor.through) + interval;
    cursor.nextPoll = Math.max(cursor.nextPoll, Math.min(slot, deadline));
  }
  cursor.pollMinutes = minutes;
  return cursor.retryAfter ?? cursor.nextPoll;
}

export function recordLogged(
  history: PriorityHistory,
  prediction: PredictionSubmission,
  now: number
) {
  const { source, marketId } = prediction;
  history.matches.push({
    authorId: source.authorId,
    marketId,
    postedAt: Date.parse(source.postedAt),
  });
  retainMatches(history, now);
}
