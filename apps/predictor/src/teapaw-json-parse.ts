import type { PredictorAccount } from '@prediction-club/shared/predictions';
import { z } from 'zod';
import { postedMillis, type FeedPage, type FeedPost } from './teapaw-parse';

const id = z.string().regex(/^[1-9]\d{0,18}$/);
const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
const post = z.object({
  id,
  author: z.object({ id, username: z.string().regex(/^[a-zA-Z0-9_]{1,15}$/) }),
  text: z.string().transform(normalize),
  pinned: z.boolean().optional(),
  in_reply_to_status_id: id.optional(),
  conversation_id: id.optional(),
  reply_to: z.array(z.string()).optional(),
  quote: z
    .object({ text: z.string().transform(normalize), unavailable: z.string().optional() })
    .optional(),
});

// The API flattens reposts to the original post, including its original author
// and ID. Any wrapper field disqualifies it, even for a self-repost. Unavailable
// conversation entries can have no usable ID or author at all.
const row = z
  .object({
    unavailable: z.string().optional(),
    reposted_by: z.unknown(),
    repost_id: z.unknown(),
    reposted_at: z.unknown(),
  })
  .passthrough();
const page = z.object({
  data: z.array(row),
  meta: z.object({
    result_count: z.number().int().nonnegative(),
    cursor: z
      .string()
      .regex(/^[!-~]{1,4096}$/)
      .optional(),
  }),
  errors: z.array(z.unknown()).max(0).optional(),
});

function invalid(): never {
  throw new Error('Invalid TeaPaw timeline');
}

export function parseJsonPage(body: string, account: PredictorAccount): FeedPage {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    invalid();
  }
  const parsed = page.safeParse(raw);
  if (!parsed.success) invalid();
  const { data, meta } = parsed.data;
  if (data.length !== meta.result_count) invalid();
  const posts = new Map<string, FeedPost>();
  const candidates: string[] = [];
  const parents = new Set<string>();
  for (const entry of data) {
    if (
      entry.unavailable != null ||
      entry.reposted_by != null ||
      entry.repost_id != null ||
      entry.reposted_at != null
    )
      continue;
    const item = post.safeParse(entry);
    if (!item.success) invalid();
    const {
      id: postId,
      author,
      text,
      pinned,
      quote,
      in_reply_to_status_id: parent,
      conversation_id: root,
      reply_to,
    } = item.data;
    const sameId = author.id === account.authorId;
    const sameHandle = author.username.toLowerCase() === account.handle.toLowerCase();
    if (sameId !== sameHandle) throw new Error('TeaPaw author mismatch');
    if (parent) parents.add(parent);
    if (root && root !== postId) parents.add(root);
    if (!sameId) continue;
    if (!pinned) candidates.push(postId);
    if (!text) continue;
    const quoted = quote?.unavailable == null && quote?.text;
    const isReply = !!(parent || reply_to?.length || (root && root !== postId));
    const existing = posts.get(postId);
    if (existing && (existing.text !== text || existing.quote !== (quoted || undefined))) invalid();
    posts.set(postId, {
      source: {
        authorId: account.authorId,
        handle: account.handle,
        postId,
        postedAt: new Date(postedMillis(postId)).toISOString(),
      },
      text,
      ...(quoted ? { quote: quoted } : {}),
      ...(isReply || existing?.isReply ? { isReply: true } : {}),
    });
  }

  // A reply page can include old thread context ahead of a newer reply.
  // Only descending timeline IDs can demonstrate overlap with the last poll.
  const anchors: string[] = [];
  for (const candidate of candidates.reverse()) {
    if (parents.has(candidate)) continue;
    if (!anchors.length || BigInt(candidate) > BigInt(anchors.at(-1)!)) anchors.push(candidate);
  }
  return {
    posts: [...posts.values()].sort((a, b) =>
      Number(BigInt(b.source.postId) - BigInt(a.source.postId))
    ),
    anchors: anchors.reverse(),
    ...(meta.cursor ? { next: meta.cursor } : {}),
  };
}
