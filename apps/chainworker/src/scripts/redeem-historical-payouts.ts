import fs from 'fs';
import path from 'path';
import { config as loadDotEnv } from 'dotenv';
import { failureSummary } from '../worker-state';

type CliArgs = Record<string, string | boolean>;

function loadEnv() {
  const cwd = process.cwd();
  const fallbackCandidates = [path.resolve(cwd, '../../.env'), path.resolve(cwd, '../web/.env')];
  const loaded = new Set<string>();

  for (const candidate of fallbackCandidates) {
    if (!fs.existsSync(candidate)) continue;
    if (loaded.has(candidate)) continue;
    loadDotEnv({ path: candidate, override: false });
    loaded.add(candidate);
  }

  const chainworkerEnv = path.resolve(cwd, '.env');
  if (fs.existsSync(chainworkerEnv)) {
    loadDotEnv({ path: chainworkerEnv, override: true });
  }
}

function parseArgs(argv = process.argv.slice(2)): CliArgs {
  const args: CliArgs = {};
  for (const rawArg of argv) {
    if (!rawArg.startsWith('--')) continue;
    const body = rawArg.slice(2);
    const eq = body.indexOf('=');
    if (eq < 0) {
      args[body] = true;
      continue;
    }
    const key = body.slice(0, eq);
    const value = body.slice(eq + 1);
    args[key] = value;
  }
  return args;
}

function getOptionalStringArg(args: CliArgs, key: string): string | null {
  const value = args[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getOptionalNumberArg(args: CliArgs, key: string): number | null {
  const value = args[key];
  if (typeof value !== 'string') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

async function main() {
  loadEnv();
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required');
  }

  const [{ prisma }, { pendingRoundSelect }, { ChainWorkerDBController }, { repairHistoricalRound }] =
    await Promise.all([
      import('@prediction-club/db'),
      import('../types/chainworker-db'),
      import('../controllers/ChainWorkerDBController'),
      import('../historical-repair'),
    ]);

  const args = parseArgs();
  const clubSlug = getOptionalStringArg(args, 'club-slug');
  const roundId = getOptionalStringArg(args, 'round-id');
  const limit = getOptionalNumberArg(args, 'limit');
  // Only a bare --execute permits writes. A dry-run flag always takes precedence.
  const dryRun = args.execute !== true || 'dry-run' in args;
  if (!dryRun) {
    // Reject malformed filters instead of accidentally repairing every round.
    for (const arg of process.argv.slice(2)) {
      if (arg === '--execute' || /^--(?:club-slug|round-id)=\S+$/.test(arg)) continue;
      if (/^--limit=\d+$/.test(arg) && limit && Number.isSafeInteger(limit)) continue;
      throw new Error('Use --execute with optional --club-slug=…, --round-id=…, or --limit=N');
    }
  }

  const rounds = await prisma.predictionRound.findMany({
    where: {
      status: { in: ['SETTLED', 'RESOLVED'] },
      resolvedAt: { not: null },
      ...(clubSlug ? { club: { slug: clubSlug } } : {}),
      ...(roundId ? { id: roundId } : {}),
    },
    orderBy: { createdAt: 'asc' },
    take: limit ?? undefined,
    select: pendingRoundSelect,
  });

  console.log(
    `[chainworker] Historical redemption scan starting. rounds=${rounds.length}${clubSlug ? ` club=${clubSlug}` : ''}${roundId ? ` round=${roundId}` : ''}${dryRun ? ' dryRun=true' : ''}`
  );

  let repairedRounds = 0;
  let skippedRounds = 0;
  let failedRounds = 0;

  for (const round of rounds) {
    try {
      const result = await repairHistoricalRound(round, dryRun);
      if (result.status === 'skipped') skippedRounds++;
      if (result.status === 'repaired') repairedRounds++;
      console.log('[chainworker] Historical redemption', {
        roundId: round.id,
        marketSlug: round.marketSlug,
        ...result,
      });
    } catch (error) {
      failedRounds += 1;
      const message = failureSummary(error);
      if (!dryRun && round.status === 'RESOLVED') {
        await ChainWorkerDBController.markRoundRedemptionError(round.id, message);
      }
      console.error('[chainworker] Historical redemption round failed', {
        roundId: round.id,
        marketSlug: round.marketSlug,
        error: message,
      });
    }
  }

  console.log('[chainworker] Historical redemption complete', {
    scannedRounds: rounds.length,
    repairedRounds,
    skippedRounds,
    failedRounds,
    dryRun,
  });
}

main()
  .finally(async () => {
    const { prisma } = await import('@prediction-club/db');
    await prisma.$disconnect();
  })
  .catch((error) => {
    console.error('[chainworker] Historical redemption failed:', failureSummary(error));
    process.exitCode = 1;
  });
