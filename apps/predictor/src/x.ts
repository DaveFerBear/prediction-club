import type { PredictorAccount, SourcePost } from '@prediction-club/shared/predictions';
import { z } from 'zod';

const id = z.string().regex(/^[1-9]\d{0,18}$/);
const note = z.object({ text: z.string() }).optional();
const content = z.object({ id, text: z.string(), note_tweet: note, note_post: note });
const references = z.array(z.object({ id, type: z.string() })).optional();
const timeline = z.object({
  data: z
    .array(
      content.extend({
        author_id: id,
        created_at: z.string().datetime(),
        referenced_tweets: references,
        referenced_posts: references,
      })
    )
    .default([]),
  meta: z.object({
    result_count: z.number().int().nonnegative(),
    next_token: z.string().min(1).optional(),
  }),
  includes: z
    .object({
      tweets: z.array(content).optional(),
      posts: z.array(content).optional(),
    })
    .optional(),
  errors: z
    .array(z.object({ resource_id: id.optional(), resource_type: z.string().optional() }))
    .optional(),
});

function fullText(post: z.infer<typeof content>) {
  return post.note_tweet?.text ?? post.note_post?.text ?? post.text;
}

// Return the entire [start, end) window or throw. The caller can only advance
// its checkpoint once it has all pages, including those containing no originals.
export async function fetchPosts(
  account: PredictorAccount,
  startTime: string,
  endTime: string,
  bearerToken: string,
  signal: AbortSignal
): Promise<SourcePost[]> {
  const start = Date.parse(startTime);
  const end = Date.parse(endTime);
  if (!id.safeParse(account.authorId).success || !(start < end) || !/^[!-~]+$/.test(bearerToken)) {
    throw new Error('Invalid X timeline request');
  }
  const url = new URL(`https://api.x.com/2/users/${account.authorId}/tweets`);
  url.search = new URLSearchParams({
    start_time: new Date(Math.floor(start / 1000) * 1000).toISOString(),
    end_time: new Date(Math.ceil(end / 1000) * 1000).toISOString(),
    max_results: '100',
    exclude: 'retweets',
    'tweet.fields': 'author_id,created_at,note_tweet,referenced_tweets',
    expansions: 'referenced_tweets.id',
  }).toString();

  const posts = new Map<string, SourcePost>();
  const tokens = new Set<string>();
  let received = 0;
  for (;;) {
    signal.throwIfAborted();
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${bearerToken}` },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    // X's timeline guide uses tweet.fields. The newer Get Posts schema
    // uses post.fields and moves references and author IDs to expansions.
    if (response.status === 400 && !tokens.size && url.searchParams.has('tweet.fields')) {
      url.searchParams.delete('tweet.fields');
      url.searchParams.set('post.fields', 'created_at,note_post');
      url.searchParams.set('expansions', 'author_id,referenced_posts');
      continue;
    }
    if (!response.ok) throw new Error(`X timeline HTTP ${response.status}`);
    const parsed = timeline.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new Error('Invalid X timeline response');
    const { data, includes, meta, errors } = parsed.data;
    if (data.length !== meta.result_count) throw new Error('Invalid X timeline result count');
    received += data.length;
    // X only exposes the most recent 3,200 posts on this endpoint.
    if (received >= 3200) throw new Error('X timeline history limit reached');

    const expanded = new Map(
      (includes?.tweets ?? includes?.posts ?? []).map((p) => [p.id, fullText(p)])
    );
    const referenced = new Set<string>();
    for (const post of data) {
      if (post.author_id !== account.authorId) throw new Error('X timeline author mismatch');
      const refs = post.referenced_tweets ?? post.referenced_posts ?? [];
      for (const ref of refs) referenced.add(ref.id);
      if (refs.some((ref) => ref.type === 'retweeted')) continue;
      const time = Date.parse(post.created_at);
      if (time < start || time >= end || posts.has(post.id)) continue;
      const quoted = refs.find((ref) => ref.type === 'quoted');
      const quote = quoted && expanded.get(quoted.id);
      posts.set(post.id, {
        source: { ...account, postId: post.id, postedAt: new Date(time).toISOString() },
        text: fullText(post),
        ...(quote ? { quote } : {}),
      });
    }
    // A deleted or inaccessible referenced post only removes quote context.
    // An error on the timeline itself must not be mistaken for an empty page.
    for (const error of errors ?? []) {
      if (
        !['tweet', 'post'].includes(error.resource_type ?? '') ||
        !referenced.has(error.resource_id ?? '')
      ) {
        throw new Error('Incomplete X timeline');
      }
    }
    if (!meta.next_token) break;
    if (tokens.has(meta.next_token) || tokens.size >= 64)
      throw new Error('X pagination did not complete');
    tokens.add(meta.next_token);
    url.searchParams.set('pagination_token', meta.next_token);
  }
  return [...posts.values()].sort(
    (a, b) =>
      a.source.postedAt.localeCompare(b.source.postedAt) ||
      Number(BigInt(a.source.postId) - BigInt(b.source.postId))
  );
}
