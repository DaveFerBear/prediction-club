import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config';
import { ingest, processJobs, POLL_MS } from './pipeline';
import { runtime } from './runtime';
import { openStore } from './state';
import { startRoster } from './roster';

function log(event: string, fields: Record<string, unknown> = {}) {
  process.stdout.write(
    JSON.stringify({ ...fields, event: 'predictor.' + event, at: new Date().toISOString() }) + '\n'
  );
}

const shutdown = new AbortController();
process.once('SIGINT', () => shutdown.abort());
process.once('SIGTERM', () => shutdown.abort());

async function run() {
  const settings = config(process.env);
  const store = openStore(settings.stateDir);
  const { signal } = shutdown;
  const refreshRoster = await startRoster(settings, store, signal, log);
  log('started', {
    source: 'teapaw',
    clubs: settings.clubs.length,
    accounts: settings.intervals.size,
    held: settings.total - settings.intervals.size,
    intervalMs: POLL_MS,
    logOnly: true,
    databaseRoster: settings.databaseRoster,
  });
  const feed = runtime(settings, signal, log);
  async function loop(step: () => Promise<void>) {
    while (!signal.aborted) {
      const start = Date.now();
      await step();
      const due = start + POLL_MS;
      while (Date.now() < due) await sleep(due - Date.now(), undefined, { signal });
    }
  }
  // One writer per queue and synchronous checkpointing on the same event loop.
  // An agent waiting on tools must never suspend feed collection.
  await Promise.all([
    loop(async () => {
      await ingest(store, feed);
      // Keep roster network latency out of the clock used to schedule the next read.
      await refreshRoster();
      store.heartbeat();
    }),
    // Only the feed reader keeps its rate limiter across scans. Refresh Gamma caches each poll.
    loop(() => processJobs(store, runtime(settings, signal, log))),
  ]);
}
run().catch((error) => {
  if (shutdown.signal.aborted) return;
  // Neither configuration values nor raw upstream errors belong in logs.
  const reason =
    error instanceof Error &&
    /^(Missing [A-Z_]+|Invalid submission credential|Invalid Predictor web origin)$/.test(
      error.message
    )
      ? error.message
      : 'Check the configuration, roster and checkpoint volume.';
  log('fatal', { reason });
  shutdown.abort();
  process.exitCode = 1;
});
