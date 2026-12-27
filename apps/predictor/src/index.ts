import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config';
import { poll, POLL_MS } from './pipeline';
import { runtime } from './runtime';
import { openStore } from './state';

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
  log('started', {
    clubs: settings.clubs.map((c) => c.clubSlug),
    intervalMs: POLL_MS,
    logOnly: true,
  });
  while (!signal.aborted) {
    const start = Date.now();
    await poll(store, runtime(settings, signal, log));
    store.heartbeat();
    await sleep(Math.max(0, POLL_MS - (Date.now() - start)), undefined, { signal });
  }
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
