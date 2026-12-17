import path from 'path';
import { installWorkerLogging, failureSummary, recordHeartbeat, workerMode } from './worker-state';
import { config as loadEnv } from 'dotenv';

const localEnvPath = path.resolve(process.cwd(), '.env');
const rootEnvPath = path.resolve(process.cwd(), '../../.env');
const webEnvPath = path.resolve(process.cwd(), '../web/.env');
loadEnv({ path: localEnvPath });
loadEnv({ path: rootEnvPath });
loadEnv({ path: webEnvPath });

const requiredEnvVars = [
  'DATABASE_URL',
  'TURNKEY_API_PUBLIC_KEY',
  'TURNKEY_API_PRIVATE_KEY',
  'POLY_BUILDER_API_KEY',
  'POLY_BUILDER_SECRET',
  'POLY_BUILDER_PASSPHRASE',
  'POLYMARKET_RELAYER_URL',
] as const;

function assertCriticalEnv() {
  const missing = requiredEnvVars.filter((name) => {
    const value = process.env[name];
    return !value || value.trim().length === 0;
  });

  if (missing.length > 0) {
    throw new Error(
      `[chainworker] Missing required env vars: ${missing.join(
        ', '
      )}. Set them in apps/chainworker/.env (or the root .env) and restart.`
    );
  }
}

assertCriticalEnv();
installWorkerLogging();

function readPositiveNumber(name: string, fallback: number) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    console.warn(`[chainworker] Invalid ${name}="${raw}". Using ${fallback}.`);
    return fallback;
  }
  return value;
}

const mode = workerMode(process.env.CHAINWORKER_MODE);
const pollIntervalMs = readPositiveNumber('CHAINWORKER_POLL_INTERVAL_MS', 30_000);
const batchSize = readPositiveNumber('CHAINWORKER_BATCH_SIZE', 25);

const shutdownState = { requested: false };

function requestShutdown(signal: string) {
  if (shutdownState.requested) return;
  shutdownState.requested = true;
  console.log(`[chainworker] Received ${signal}, shutting down...`);
}

process.on('SIGINT', () => requestShutdown('SIGINT'));
process.on('SIGTERM', () => requestShutdown('SIGTERM'));

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  // Load clients only after dotenv and log redaction have been installed.
  const { prisma } = await import('@prediction-club/db');
  const { runOnce } = await import('./poll');
  const { reconcileWithdrawals } = await import('./withdrawals');
  console.log(`[chainworker] Starting worker in ${mode} mode.`);
  console.log(`[chainworker] Poll interval ${pollIntervalMs}ms, batch size ${batchSize}.`);

  while (!shutdownState.requested) {
    const startedAt = Date.now();
    try {
      let failures = await runOnce(mode, batchSize, shutdownState);
      if (!shutdownState.requested) {
        failures += await reconcileWithdrawals(batchSize).catch((error: unknown) => {
          console.error('[chainworker] Withdrawal reconciliation failed:', failureSummary(error));
          return 1;
        });
      }
      if (!shutdownState.requested) console.log(await recordHeartbeat(failures));
    } catch (error) {
      console.error('[chainworker] Polling error:', failureSummary(error));
    }

    const elapsed = Date.now() - startedAt;
    const delay = Math.max(0, pollIntervalMs - elapsed);
    if (!shutdownState.requested && delay > 0) {
      await sleep(delay);
    }
  }

  await prisma.$disconnect();
  console.log('[chainworker] Shutdown complete.');
}

void run().catch((error) => {
  console.error('[chainworker] Startup failure:', failureSummary(error));
  process.exit(1);
});
