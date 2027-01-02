import { z } from 'zod';
import { scheduledSlugs } from '@prediction-club/shared';
import {
  FAN_ROSTER,
  loadRoster,
  MAX_SOURCE_AGE_MS,
  predictionId,
  predictionSchema,
  type PredictorAccount,
} from '@prediction-club/shared/predictions';
import type { PredictionFundingRequest } from '@prediction-club/db';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const original = z
  .object({ id, slug: z.string(), creatorId: id, createdAt: z.string().datetime() })
  .strict();
const manifest = z
  .object({
    creatorId: id,
    sender: z.string().regex(/^0x[a-f0-9A-F]{40}$/),
    rows: z.array(original).length(986),
  })
  .strict();
const origins = z
  .object({
    trustedCreatorIds: z.array(id).length(1),
    clubs: z.array(z.object({ clubId: id, creatorId: id }).strict()).length(986),
  })
  .strict();
export type OriginalClub = z.infer<typeof original> & { authors: PredictorAccount[] };

// Both files are snapshots from the original creation batch. A later administrator
// assignment, a new slug or a change to an XAccount cannot extend this set.
export function originalClubs(manifestData: unknown, originData: unknown) {
  const batch = manifest.parse(manifestData);
  const proof = origins.parse(originData);
  const roster = new Map(loadRoster(FAN_ROSTER).clubs.map((c) => [c.clubSlug, c.accounts]));
  const creators = new Map(proof.clubs.map((c) => [c.clubId, c.creatorId]));
  const result = new Map<string, OriginalClub>();
  if (proof.trustedCreatorIds[0] !== batch.creatorId || roster.size !== 986)
    throw new Error('Wrong batch');
  for (const row of batch.rows) {
    const authors = roster.get(row.slug);
    if (
      !authors ||
      result.has(row.id) ||
      row.creatorId !== batch.creatorId ||
      creators.get(row.id) !== batch.creatorId ||
      scheduledSlugs.some((s) => s === row.slug)
    )
      throw new Error('Invalid original club');
    result.set(row.id, { ...row, authors });
    roster.delete(row.slug);
  }
  return { clubs: result, sender: batch.sender };
}

type Receipt = Pick<
  PredictionFundingRequest,
  'id' | 'payload' | 'clubId' | 'createdAt' | 'expiresAt' | 'processedAt'
>;
type Profile = {
  id: string;
  slug: string;
  isPublic: boolean;
  createdAt: Date;
  createdByUserId: string | null;
  members: { userId: string }[];
  xAccounts: { authorId: string | null; handle: string; status: string }[];
};
function sameAuthor(a: PredictorAccount, b: Profile['xAccounts'][number]) {
  return a.authorId === b.authorId && a.handle.toLowerCase() === b.handle.toLowerCase();
}

export function eligibleReceipt(
  row: Receipt,
  profile: Profile,
  original: OriginalClub,
  agentUserId: string,
  enabledAt: string,
  now: number
) {
  const p = predictionSchema.safeParse(row.payload);
  if (
    !p.success ||
    row.processedAt !== null ||
    p.data.clubSlug !== original.slug ||
    predictionId(p.data) !== row.id
  )
    return false;
  const source = p.data.source;
  const posted = Date.parse(source.postedAt),
    created = row.createdAt.getTime(),
    expires = row.expiresAt.getTime(),
    start = Date.parse(enabledAt);
  if (
    posted !== Number(BigInt(source.postId) >> 22n) + 1288834974657 ||
    !(
      start <= posted &&
      start <= created &&
      posted <= created + 60000 &&
      posted <= now + 60000 &&
      created <= now + 60000 &&
      created < expires &&
      now < expires &&
      expires <= posted + MAX_SOURCE_AGE_MS
    )
  )
    return false;
  const linked = profile.xAccounts;
  return (
    original.id === row.clubId &&
    profile.id === original.id &&
    profile.slug === original.slug &&
    profile.createdByUserId === original.creatorId &&
    profile.createdAt.toISOString() === original.createdAt &&
    profile.isPublic &&
    profile.members.length === 1 &&
    profile.members[0].userId === agentUserId &&
    original.authors.length === linked.length &&
    original.authors.every((a) => linked.some((b) => sameAuthor(a, b))) &&
    linked.some((b) => sameAuthor(source, b) && ['ACTIVE', 'DORMANT'].includes(b.status))
  );
}
