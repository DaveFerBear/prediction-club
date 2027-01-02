import { openSync, constants, fstatSync, closeSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { getAddress, isAddress, zeroAddress } from 'viem';
import { z } from 'zod';
import { scheduledSlugs } from '@prediction-club/shared';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const address = z
  .string()
  .refine((x) => isAddress(x) && x !== zeroAddress)
  .transform((x) => getAddress(x));
const timestamp = z
  .string()
  .datetime()
  .refine((x) => Date.parse(x) <= Date.now());
const author = z
  .object({
    authorId: z.string().regex(/^[1-9]\d{0,29}$/),
    handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/),
  })
  .strict();
const club = author.extend({
  clubId: id,
  creatorId: id,
  agentUserId: id,
  walletId: id,
  slug: id.refine((x) => !scheduledSlugs.some((s) => x.toLowerCase() === s)),
  safe: address,
  owner: address,
});
const pilot = z
  .object({
    enabled: z.literal(true),
    enabledAt: timestamp,
    clubs: z.array(club).min(1).max(22),
  })
  .strict();

const firstMatch = z
  .object({
    enabledAt: timestamp,
    agentUserId: id,
    clubs: z.array(club.extend({ extraAuthors: z.array(author).max(3).optional() })).max(964),
  })
  .strict();
export type FirstMatchPolicy = z.infer<typeof firstMatch>;
export type FirstMatchClub = FirstMatchPolicy['clubs'][number];
type TradingClub = FirstMatchClub & { enabledAt?: string };

export function matchesPredictorAuthor(pin: FirstMatchClub, source: z.infer<typeof author>) {
  return [pin, ...(pin.extraAuthors ?? [])].some(
    (candidate) =>
      candidate.authorId === source.authorId &&
      candidate.handle.toLowerCase() === source.handle.toLowerCase()
  );
}

export function validateClubs(clubs: FirstMatchClub[], agentUserId: string) {
  if (clubs.length > 986 || clubs.some((c) => c.agentUserId !== agentUserId)) throw new Error();
  for (const key of ['clubId', 'walletId', 'slug'] as const)
    if (
      new Set(clubs.map((c) => (key === 'slug' ? c.slug.toLowerCase() : c[key]))).size !==
      clubs.length
    )
      throw new Error();
  const addresses = clubs.flatMap((c) => [c.owner, c.safe]);
  if (new Set(addresses).size !== addresses.length) throw new Error();
  const authors = clubs.flatMap((c) => [c, ...(c.extraAuthors ?? [])]);
  if (
    new Set(authors.map((a) => a.authorId)).size !== authors.length ||
    new Set(authors.map((a) => a.handle.toLowerCase())).size !== authors.length
  )
    throw new Error();
}

function readPolicyFile(path: string, maxBytes: number): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || stat.size > maxBytes) throw new Error();
    const raw = readFileSync(fd, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (raw.replace(/[ \r\n\t]/g, '') !== JSON.stringify(parsed)) throw new Error();
    return parsed;
  } finally {
    closeSync(fd);
  }
}

export function parseFirstMatchPolicy(value: unknown): FirstMatchPolicy {
  const policy = firstMatch.parse(value);
  validateClubs(policy.clubs, policy.agentUserId);
  return policy;
}

// Funding reads only the extra pins. Its base approvals and kill switch are separate.
export function readFirstMatchPolicy(): FirstMatchPolicy | null {
  const path = process.env.PREDICTOR_TRADING_POLICY_FILE;
  if (path === undefined) return null;
  try {
    if (!isAbsolute(path)) throw new Error();
    return parseFirstMatchPolicy(
      readPolicyFile(join(dirname(path), 'first-match.json'), 2 * 1024 * 1024)
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('Invalid first-match policy');
  }
}

// Re-read for every reservation, before signing and at the submission checkpoint.
// The original trading file remains the kill switch for both sets of pins.
export function predictorPolicy() {
  try {
    const path = process.env.PREDICTOR_TRADING_POLICY_FILE;
    if (!path || !isAbsolute(path)) throw new Error();
    const base = pilot.parse(readPolicyFile(path, 65536));
    const extra = readFirstMatchPolicy();
    const clubs: TradingClub[] = [...base.clubs];
    if (extra) {
      for (const pin of extra.clubs) clubs.push({ ...pin, enabledAt: extra.enabledAt });
    }
    validateClubs(clubs, extra?.agentUserId ?? base.clubs[0].agentUserId);
    return { ...base, clubs };
  } catch {
    throw new Error('Predictor trading disabled or invalid operator policy');
  }
}
