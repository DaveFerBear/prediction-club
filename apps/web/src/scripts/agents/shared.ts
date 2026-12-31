import fs from 'fs';
import path from 'path';
import { config as loadDotEnv } from 'dotenv';
import { parsePusd } from '../../lib/stake-budget';
import type { PrismaClient } from '@prediction-club/db';

const walletAddressPattern = /^0x[a-fA-F0-9]{40}$/;

export type CliArgs = Record<string, string | boolean>;

export type ScriptUser = {
  id: string;
  email: string | null;
  walletAddress: string;
  turnkeySubOrgId: string | null;
};

export { agentOwnerEmail as AGENT_OWNER_EMAIL } from '../../lib/agent-orders';

// The standalone CLIs may interact with wallets outside the Next.js bundle.
// The relayer SDK otherwise prints raw Safe requests and signatures.
export function installAgentLogging() {
  for (const method of ['log', 'warn', 'error'] as const) {
    const output = console[method].bind(console);
    console[method] = (line: unknown) => {
      if (
        typeof line === 'string' &&
        /^\[(?:agent:fund|agent:wrap|agent:approve|agent:schedule|run-agent)\] /.test(line)
      )
        output(line);
    };
  }
}

export function loadEnvForScripts() {
  const cwd = process.cwd();
  const candidates = [
    path.resolve(cwd, '../../.env'),
    path.resolve(cwd, '.env'),
    path.resolve(cwd, '../.env'),
    path.resolve(cwd, 'apps/web/.env'),
    path.resolve(cwd, '../web/.env'),
    path.resolve(cwd, 'src/scripts/agents/.env'),
    path.resolve(cwd, 'scripts/agents/.env'),
    path.resolve(cwd, 'apps/web/src/scripts/agents/.env'),
  ];

  const loaded = new Set<string>();
  // Honor explicit environment variables, then the most specific local file.
  for (const candidate of candidates.reverse()) {
    if (!fs.existsSync(candidate)) continue;
    if (loaded.has(candidate)) continue;
    loadDotEnv({ path: candidate, override: false });
    loaded.add(candidate);
  }

  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required');
  }
}

export function parseCliArgs(argv = process.argv.slice(2)): CliArgs {
  const args: CliArgs = {};

  for (const rawArg of argv) {
    if (!rawArg.startsWith('--')) continue;
    const body = rawArg.slice(2);
    const equalsIdx = body.indexOf('=');
    if (equalsIdx < 0) {
      args[body] = true;
      continue;
    }
    const key = body.slice(0, equalsIdx);
    const value = body.slice(equalsIdx + 1);
    args[key] = value;
  }

  return args;
}

// A misspelled scope or unsupported --dry-run must never fund every club.
export function parseFundingFilters(argv = process.argv.slice(2)): CliArgs {
  const filters = parseCliArgs(argv);
  if (
    argv.some((arg) => !/^--(?:agent|club-slug)=[\w-]+$/.test(arg)) ||
    Object.keys(filters).length !== argv.length
  ) {
    throw new Error('Expected optional --agent=<id> and --club-slug=<slug> filters.');
  }
  return filters;
}

export function getRequiredStringArg(args: CliArgs, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing required argument --${key}=...`);
  }
  return value.trim();
}

export function getOptionalStringArg(args: CliArgs, key: string): string | null {
  const value = args[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function getBooleanArg(args: CliArgs, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return fallback;
}

export function getPositiveIntArg(
  args: CliArgs,
  key: string,
  fallback: number,
  opts: { min?: number; max?: number } = {}
) {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid integer argument --${key}`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Argument --${key} must be a positive integer`);
  }
  if (opts.min !== undefined && parsed < opts.min) {
    throw new Error(`Argument --${key} must be >= ${opts.min}`);
  }
  if (opts.max !== undefined && parsed > opts.max) {
    throw new Error(`Argument --${key} must be <= ${opts.max}`);
  }
  return parsed;
}

export function parseUsdcToBaseUnits(amount: string, minBaseUnits = 1_000_000n) {
  const parsed = parsePusd(amount);
  if (parsed === null) throw new Error('Expected a pUSD amount with up to six decimal places.');

  if (parsed < minBaseUnits) {
    throw new Error('Amount must be at least 1.00 pUSD');
  }

  return parsed;
}

export function isWalletAddress(value: string) {
  return walletAddressPattern.test(value);
}

export async function resolveOwnerUser(
  prisma: PrismaClient,
  ownerArg: string
): Promise<ScriptUser> {
  const trimmed = ownerArg.trim();
  const lower = trimmed.toLowerCase();

  if (!trimmed.includes('@') && !isWalletAddress(trimmed)) throw new Error('Invalid owner');
  // The unique email index is case sensitive. Never choose between two matches.
  const [user, duplicate] = await prisma.user.findMany({
    where: trimmed.includes('@')
      ? { email: { equals: lower, mode: 'insensitive' } }
      : { walletAddress: lower },
    select: { id: true, email: true, walletAddress: true, turnkeySubOrgId: true },
    take: 2,
  });
  if (duplicate) throw new Error('Ambiguous agent owner');

  if (!user) {
    throw new Error(`Could not find user for owner "${ownerArg}"`);
  }

  return user;
}

export function logJsonSummary(label: string, payload: unknown) {
  console.log(`${label}\n${JSON.stringify(payload, null, 2)}`);
}

export function daysAgo(days: number) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}
