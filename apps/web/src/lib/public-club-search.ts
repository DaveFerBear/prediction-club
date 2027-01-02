import { prisma, type Prisma } from '@prediction-club/db';
import { FAN_ROSTER, isXAccountRoster, loadRoster } from '@prediction-club/shared/predictions';

// Hosts share a directory entry. Key their names by stable X IDs so a handle can change.
const hostNames = new Map([
  ['3840', 'jason calacanis'],
  ['3291691', 'chamath palihapitiya'],
  ['1137701', 'david sacks'],
  ['16359535', 'david friedberg'],
]);

function rank(text: string, term: string) {
  if (text === term) return 0;
  if (text.startsWith(term)) return 1;
  return text.includes(term) ? 2 : Infinity;
}

export async function searchPublicClubs(
  query: string,
  order: 'relevance' | 'newest' = 'relevance'
) {
  const handlesOnly = query.startsWith('@');
  const term = query.replace(/^@/, '').trim().toLowerCase();
  // Prisma contains uses ILIKE. Keep underscores, percent signs and backslashes literal.
  const contains = { contains: term.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
  const ranks = new Map<string, number>();
  function add(slug: string, handle: string, authorId: string) {
    let best = Math.min(ranks.get(slug) ?? Infinity, rank(handle.toLowerCase(), term));
    if (slug === 'all-in' && !handlesOnly) {
      const name = hostNames.get(authorId);
      best = Math.min(
        best,
        rank('all in', term),
        rank('allin', term),
        name ? rank(name, term) : Infinity
      );
    }
    if (Number.isFinite(best)) ranks.set(slug, best);
  }

  if (isXAccountRoster(process.env.PREDICTOR_CLUBS_JSON)) {
    const filters: Prisma.XAccountWhereInput[] = [{ handle: contains }];
    if (!handlesOnly) filters.push({ club: { slug: 'all-in' } });
    const accounts = await prisma.xAccount.findMany({
      where: { status: { in: ['ACTIVE', 'DORMANT'] }, club: { isPublic: true }, OR: filters },
      select: { handle: true, authorId: true, club: { select: { slug: true } } },
    });
    for (const { handle, authorId, club } of accounts) {
      if (club && authorId) add(club.slug, handle, authorId);
    }
  } else {
    for (const { clubSlug, accounts } of loadRoster(FAN_ROSTER).clubs) {
      for (const { handle, authorId } of accounts) add(clubSlug, handle, authorId);
    }
  }

  const matches: Prisma.ClubWhereInput[] = [{ slug: { in: [...ranks.keys()] } }];
  if (!handlesOnly) matches.push({ name: contains });

  // Rank only the candidate names and handles. Enrich just the requested page.
  const candidates = await prisma.club.findMany({
    where: { isPublic: true, OR: matches },
    select: { id: true, slug: true, name: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  if (order === 'newest') return candidates.map(({ id }) => id);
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
