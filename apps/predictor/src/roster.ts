import {
  initialMatches,
  parseXAccountRoster,
  priorityStats,
  type PriorityReport,
} from '@prediction-club/shared/predictions';
import type { Config } from './config';
import type { Store } from './state';

const hour = 60 * 60_000;

async function request(settings: Config, signal: AbortSignal, report?: PriorityReport) {
  const url = new URL('/api/internal/x-accounts', settings.webOrigin);
  const response = await fetch(url, {
    method: report ? 'PATCH' : 'GET',
    redirect: 'error',
    cache: 'no-store',
    headers: {
      Authorization: 'Bearer ' + settings.serviceToken,
      'Content-Type': 'application/json',
    },
    body: report ? JSON.stringify(report) : undefined,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw new Error('Roster request failed');
  const result = await response.json();
  if (result?.success !== true) throw new Error('Invalid roster response');
  return result.data;
}

// A fresh process must obtain a valid roster before touching cursors or processing jobs.
export async function loadInitialRoster(settings: Config, signal: AbortSignal) {
  if (!settings.databaseRoster) return;
  const next = parseXAccountRoster(await request(settings, signal));
  Object.assign(settings, next);
}

export async function startRoster(
  settings: Config,
  store: Store,
  signal: AbortSignal,
  log: (event: string, fields: Record<string, unknown>) => void
) {
  if (!settings.databaseRoster) return async () => {};
  await loadInitialRoster(settings, signal);
  const { state } = store;
  const history = (state.priority ??= { matches: [...initialMatches], lastSync: Date.now() });
  const startedAt = (history.startedAt ??= Date.now());
  store.save();
  let reloadAt = Date.now() + hour;
  return async () => {
    const now = Date.now();
    // During a reader cooldown or an agent outage, keep yesterday's ranking.
    const healthy =
      (state.feedPauseUntil ?? 0) <= now &&
      !state.jobs.some((job) => job.failures) &&
      !state.outbox.some((entry) => entry.failures);
    if (healthy && now - (history.lastSync ?? 0) >= 24 * hour) {
      const report = {
        asOf: new Date(now).toISOString(),
        startedAt: new Date(startedAt).toISOString(),
        stats: priorityStats(history, now),
        reactivated: Object.entries(state.accounts)
          .filter(([, cursor]) => cursor.reactivated)
          .map(([id]) => id),
      };
      try {
        const result = await request(settings, signal, report);
        if (result?.asOf !== report.asOf || !Number.isSafeInteger(result.updated))
          throw new Error('Missing priority receipt');
        history.lastSync = now;
        reloadAt = now;
        store.save();
        log('priorities_updated', {
          authors: report.stats.length,
          updated: result.updated,
          reactivated: report.reactivated.length,
        });
      } catch {
        signal.throwIfAborted();
        log('priority_update_failed', {});
      }
    }
    if (now < reloadAt) return;
    try {
      await loadInitialRoster(settings, signal);
      reloadAt = now + hour;
      log('roster_refreshed', { accounts: settings.intervals.size, clubs: settings.clubs.length });
    } catch {
      // Retry next tick with the last verified roster. Web checks every submission independently.
      signal.throwIfAborted();
      log('roster_refresh_failed', { accounts: settings.intervals.size });
    }
  };
}
