// Server-only contract between Predictor and web. Keep this out of the browser barrel.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fanAccounts } from './fan-accounts';
export * from './x-account-priorities';

export const MAX_SOURCE_AGE_MS = 24 * 60 * 60 * 1000;
const id = z.string().regex(/^[1-9]\d{0,29}$/);
const slug = z
  .string()
  .max(50)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const account = z
  .object({
    authorId: id,
    handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/),
  })
  .strict();
const club = z
  .object({
    clubSlug: slug,
    accounts: z.array(account).min(1),
    matching: z.enum(['standard', 'strict']).default('standard'),
    guidance: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export type PredictorAccount = z.infer<typeof account>;
export type PredictorClub = z.infer<typeof club>;

function validateClubs(input: unknown): PredictorClub[] {
  const clubs = z.array(club).parse(input);
  const slugs = new Set<string>();
  const handles = new Map<string, string>();
  const authors = new Map<string, string>();
  for (const item of clubs) {
    if (slugs.has(item.clubSlug)) throw new Error('Duplicate club slug');
    slugs.add(item.clubSlug);
    const seen = new Set<string>();
    for (const { authorId, handle } of item.accounts) {
      const normalized = handle.toLowerCase();
      if (
        seen.has(authorId) ||
        (handles.has(normalized) && handles.get(normalized) !== authorId) ||
        (authors.has(authorId) && authors.get(authorId) !== normalized)
      ) {
        throw new Error('Duplicate or conflicting X account');
      }
      seen.add(authorId);
      handles.set(normalized, authorId);
      authors.set(authorId, normalized);
    }
  }
  return clubs;
}

// Keep the allowlist in one server-only package, not a 100 KB environment variable.
// Both the web endpoint and worker still have to opt in to this specific snapshot.
export const FAN_ROSTER = '{"roster":"fan-clubs-1000"}';
export const X_ACCOUNT_ROSTER = '{"roster":"x-accounts"}';

export function isXAccountRoster(raw?: string) {
  try {
    return !!raw && JSON.stringify(JSON.parse(raw)) === X_ACCOUNT_ROSTER;
  } catch {
    return false;
  }
}

const allInGuidance =
  'Attribute a call to its individual author. A host quoting another host does not imply endorsement.';

const rosterResponse = z
  .object({
    total: z.number().int().positive(),
    held: z.number().int().nonnegative(),
    accounts: z.array(
      account.extend({
        clubSlug: slug,
        minutes: z.union([z.literal(20), z.literal(40), z.literal(240), z.literal(1440)]),
        override: z.boolean(),
      })
    ),
  })
  .strict();

// Validate the entire response before replacing a running poller's roster.
export function parseXAccountRoster(input: unknown) {
  const { total, held, accounts } = rosterResponse.parse(input);
  if (held + accounts.length !== total) throw new Error('Invalid X roster size');
  const groups = new Map<string, PredictorClub>();
  const intervals = new Map<string, number>();
  const pollOverrides = new Set<string>();
  for (const { clubSlug, authorId, handle, minutes, override } of accounts) {
    if (intervals.has(authorId)) throw new Error('Duplicate X author');
    const group: PredictorClub = groups.get(clubSlug) ?? {
      clubSlug,
      accounts: [],
      matching: 'standard',
      ...(clubSlug === 'all-in' ? { guidance: allInGuidance } : {}),
    };
    group.accounts.push({ authorId, handle });
    groups.set(clubSlug, group);
    intervals.set(authorId, minutes);
    if (override) pollOverrides.add(authorId);
  }
  return { clubs: validateClubs([...groups.values()]), intervals, pollOverrides, total };
}

function buildFanRoster() {
  const hosts = new Set(['jason', 'davidsacks', 'chamath', 'friedberg']);
  const slugs = new Set<string>();
  const accounts = fanAccounts.flatMap(([handle, authorId, minutes]) => {
    if (!authorId || !minutes) return [];
    const key = handle.toLowerCase();
    const clubSlug = hosts.has(key)
      ? 'all-in'
      : key === 'elonmusk'
        ? 'elon'
        : key.replace(/_+/g, '-').replace(/^-|-$/g, '');
    if (!hosts.has(key) && slugs.has(clubSlug)) throw new Error('Duplicate fan club identity');
    slugs.add(clubSlug);
    return [{ handle, authorId, minutes, clubSlug, override: false }];
  });
  return parseXAccountRoster({
    accounts,
    total: fanAccounts.length,
    held: fanAccounts.length - accounts.length,
  });
}

let bundled: ReturnType<typeof buildFanRoster> | undefined;
export function loadRoster(raw?: string) {
  const input = raw ? JSON.parse(raw) : [];
  if (JSON.stringify(input) === FAN_ROSTER) return (bundled ??= buildFanRoster());
  const clubs = validateClubs(input);
  const intervals = new Map<string, number>();
  for (const group of clubs) for (const { authorId } of group.accounts) intervals.set(authorId, 40);
  return { clubs, intervals, total: intervals.size };
}

export function loadClubs(raw?: string): PredictorClub[] {
  return loadRoster(raw).clubs;
}

const source = account.extend({
  postId: id,
  postedAt: z.string().datetime(),
});
export type SourcePost = {
  source: z.infer<typeof source>;
  text: string;
  quote?: string;
};

export const predictionSchema = z
  .object({
    clubSlug: slug,
    source,
    marketId: id,
    outcome: z.string().trim().min(1).max(200),
    rulesDigest: z.string().regex(/^[0-9a-f]{64}$/),
    forecast: z.string().trim().min(1).max(500),
    matchKind: z.enum(['direct', 'inferred']),
    rationale: z.string().trim().min(1).max(1000),
  })
  .strict();
export type PredictionSubmission = z.infer<typeof predictionSchema>;

// Retries share a log identity. A reversal on the same post is a conflict.
export function predictionId(p: PredictionSubmission) {
  return `predictor:${p.clubSlug}:${p.source.postId}:${p.marketId}`;
}

const gammaMarket = z.object({
  id,
  conditionId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  version: z.literal('v1'),
  active: z.literal(true),
  closed: z.literal(false),
  archived: z.literal(false).optional(),
  acceptingOrders: z.literal(true),
  question: z.string().trim().min(1),
  description: z.string().trim().min(1),
  endDate: z.string(),
  acceptingOrdersTimestamp: z.string().nullish(),
  startDate: z.string().nullish(),
  outcomes: z.unknown(),
  clobTokenIds: z.unknown(),
  events: z.array(z.object({ id: id })).optional(),
});

export type MarketSnapshot = {
  id: string;
  question: string;
  rules: string;
  listed: string;
  end: string;
  outcomes: string[];
  conditionId: string;
  eventId?: string;
};

function pair(value: unknown, item: z.ZodString) {
  const list: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  return z.array(item).length(2).parse(list);
}

// Gamma returns encoded JSON arrays as well as arrays. Both services must evaluate
// the same listed and still open two-outcome contract, ignoring price movements.
export function marketSnapshot(
  raw: unknown,
  postedAt: string,
  now = Date.now()
): MarketSnapshot | null {
  const parsed = gammaMarket.safeParse(raw);
  if (!parsed.success) return null;
  const market = parsed.data;
  const listed = Date.parse(market.acceptingOrdersTimestamp ?? market.startDate ?? '');
  const post = Date.parse(postedAt);
  const end = Date.parse(market.endDate);
  if (!(listed <= post && end > post && end > now)) return null;

  let outcomes, tokens;
  try {
    outcomes = pair(market.outcomes, z.string().trim().min(1).max(200));
    tokens = pair(market.clobTokenIds, z.string().regex(/^[1-9]\d*$/));
  } catch {
    return null;
  }
  if (outcomes[0] === outcomes[1] || tokens[0] === tokens[1]) return null;
  return {
    id: market.id,
    question: market.question,
    rules: market.description,
    end: new Date(end).toISOString(),
    listed: new Date(listed).toISOString(),
    outcomes,
    conditionId: market.conditionId.toLowerCase(),
    eventId: market.events?.[0]?.id,
  };
}

export function rulesDigest(market: MarketSnapshot) {
  const fields = [market.question, market.rules, market.end, market.outcomes, market.conditionId];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
