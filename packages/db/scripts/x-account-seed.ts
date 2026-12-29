import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PrismaClient, XAccountStatus } from '@prisma/client';
import { fanAccounts } from '../../shared/src/fan-accounts';
import {
  FAN_ROSTER,
  loadRoster,
  initialMatches,
  priorityStats,
  rankAccounts,
  snapshotAt,
} from '../../shared/src/predictions';

// Only the initial import reads the bundled roster. No dependency on local research outputs.
export function initialAccounts() {
  const { clubs } = loadRoster(FAN_ROSTER);
  const byAuthor = new Map(
    clubs.flatMap((c) => c.accounts.map((a) => [a.authorId, c.clubSlug] as const))
  );
  const history = readFileSync(join(__dirname, 'x-account-history.tsv'), 'utf8')
    .trimEnd()
    .split(/\r?\n/)
    .slice(1);
  const priors = new Map(
    history.map((row) => {
      const [handle, matches, fast, volume, holdReason] = row.split('\t');
      return [
        handle,
        {
          historicalMatches: Number(matches),
          historicalFastMatches: Number(fast),
          postsPerDay: Number(volume),
          holdReason: holdReason || null,
        },
      ];
    })
  );
  if (
    priors.size !== 1000 ||
    history.length !== 1000 ||
    fanAccounts.length !== 1000 ||
    clubs.length !== 986
  )
    throw new Error('Unexpected bootstrap roster');
  const accounts = fanAccounts.map(([handle, authorId, minutes]) => {
    const prior = priors.get(handle);
    const clubSlug = authorId ? byAuthor.get(authorId) : undefined;
    if (
      !prior ||
      !!prior.holdReason !== !minutes ||
      !!minutes !== !!clubSlug ||
      ![prior.historicalMatches, prior.historicalFastMatches, prior.postsPerDay].every(
        (n) => Number.isFinite(n) && n >= 0
      )
    )
      throw new Error('Invalid X account history for ' + handle);
    const status: XAccountStatus =
      minutes === 0 ? 'DISABLED' : minutes === 1440 ? 'DORMANT' : 'ACTIVE';
    return { handle, authorId, clubSlug, status, ...prior, pollOverrideMinutes: null };
  });
  const plan = rankAccounts(accounts, {
    asOf: new Date(snapshotAt).toISOString(),
    startedAt: new Date(snapshotAt).toISOString(),
    stats: priorityStats({ matches: initialMatches }, snapshotAt),
    reactivated: [],
  });
  const ranked = new Map(plan.map((r) => [r.authorId, r]));
  const rows = accounts.map((a) => {
    const r = a.authorId ? ranked.get(a.authorId) : undefined;
    return {
      ...a,
      predictionVelocity: r?.predictionVelocity ?? 0,
      pollMinutes: r?.pollMinutes ?? 0,
      lastPredictionAt: r?.lastPredictionAt ? new Date(r.lastPredictionAt) : null,
      priorityUpdatedAt: r ? new Date(snapshotAt) : null,
    };
  });
  for (const [minutes, n] of [
    [20, 10],
    [40, 33],
    [240, 881],
    [1440, 65],
    [0, 11],
  ]) {
    if (rows.filter((row) => row.pollMinutes === minutes).length !== n)
      throw new Error('Unexpected initial polling schedule');
  }
  return rows;
}

export async function seedXAccounts(db: PrismaClient) {
  const seed = initialAccounts();
  const slugs = [...new Set(seed.flatMap((r) => (r.clubSlug ? [r.clubSlug] : [])))];
  return db.$transaction(
    async (tx) => {
      const clubs = await tx.club.findMany({
        where: {
          slug: { in: slugs },
          isPublic: true,
          members: {
            some: {
              user: { email: 'predictionclubagent@gmail.com' },
              role: 'ADMIN',
              status: 'ACTIVE',
            },
          },
        },
        select: { id: true, slug: true },
      });
      const ids = new Map(clubs.map((c) => [c.slug, c.id]));
      if (ids.size !== slugs.length)
        throw new Error(
          'Missing public clubs or expected admin: ' + slugs.filter((s) => !ids.has(s)).join(', ')
        );
      const rows = seed.map(({ clubSlug, ...row }) => ({
        ...row,
        clubId: clubSlug ? ids.get(clubSlug)! : null,
      }));
      // Reruns preserve manual priorities and holds. A conflicting identity rolls back the insert.
      const result = await tx.xAccount.createMany({ data: rows, skipDuplicates: true });
      const stored = await tx.xAccount.findMany({
        select: { handle: true, authorId: true, clubId: true },
      });
      const found = new Map(stored.map((r) => [r.handle, r]));
      for (const row of rows) {
        const match = found.get(row.handle);
        if (!match || match.authorId !== row.authorId || match.clubId !== row.clubId)
          throw new Error('X identity or club conflict for ' + row.handle);
      }
      return { inserted: result.count, verified: rows.length, clubs: clubs.length };
    },
    { timeout: 30000, isolationLevel: 'Serializable' }
  );
}
