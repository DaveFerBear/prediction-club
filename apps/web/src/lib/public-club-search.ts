import { prisma, type Prisma } from '@prediction-club/db';
import { FAN_ROSTER, loadRoster } from '@prediction-club/shared/predictions';

// Hosts share a directory entry even when their names aren't in the club title.
const allInNames = [
  'all in',
  'allin',
  'jason calacanis',
  'chamath palihapitiya',
  'david sacks',
  'david friedberg',
];
const roster = loadRoster(FAN_ROSTER).clubs.map(({ clubSlug, accounts }) => ({
  slug: clubSlug,
  handles: accounts.map(({ handle }) => handle.toLowerCase()),
}));

function rank(text: string, term: string) {
  if (text === term) return 0;
  if (text.startsWith(term)) return 1;
  return text.includes(term) ? 2 : Infinity;
}

export async function searchPublicClubs(query: string) {
  const handlesOnly = query.startsWith('@');
  const term = query.replace(/^@/, '').trim().toLowerCase();
  const ranks = new Map<string, number>();
  for (const { slug, handles } of roster) {
    const aliases = slug === 'all-in' && !handlesOnly ? [...handles, ...allInNames] : handles;
    const best = Math.min(...aliases.map((alias) => rank(alias, term)));
    if (Number.isFinite(best)) ranks.set(slug, best);
  }

  // Prisma contains uses ILIKE. Keep underscores, percent signs and backslashes literal.
  const matches: Prisma.ClubWhereInput[] = [{ slug: { in: [...ranks.keys()] } }];
  if (!handlesOnly) {
    matches.push({ name: { contains: term.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' } });
  }

  // Rank only the candidate names and handles. Enrich just the requested page.
  const candidates = await prisma.club.findMany({
    where: { isPublic: true, OR: matches },
    select: { id: true, slug: true, name: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  return candidates
    .map(({ id, slug, name }) => ({
      id,
      score: Math.min(
        ranks.get(slug) ?? Infinity,
        handlesOnly ? Infinity : rank(name.toLowerCase(), term)
      ),
    }))
    .sort((a, b) => a.score - b.score)
    .map(({ id }) => id);
}
