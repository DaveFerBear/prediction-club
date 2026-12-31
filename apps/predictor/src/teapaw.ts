import type { PredictorAccount } from '@prediction-club/shared/predictions';
import { parseHtml, parseRss, postedMillis, type FeedPage, type FeedPost } from './teapaw-parse';

const origin = 'https://www.teapaw.org';
const minute = 60_000;
const maxPages = 12;
const maxBytes = 2 * 1024 * 1024;

// A partial read can enqueue fresh, attributed posts without advancing the
// last fully covered window. Resume a cursor only while the heads overlap.
export type Recovery = {
  head: string[];
  until: number;
  depth: number;
  next: string;
  recent: string[];
  failures: number;
  retryAfter: number;
};

export type FeedWindow = {
  since: number; // First activation or the 24-hour age limit, whichever is later.
  through: number;
  until: number;
  anchors: string[];
  recovery?: Recovery;
  resumeOnly?: boolean;
};
export type FeedRead = Pick<FeedPage, 'posts' | 'anchors'> & {
  recovery?: Recovery;
};

export class FeedError extends Error {
  constructor(
    message: string,
    readonly pauseUntil?: number,
    readonly status?: number
  ) {
    super(message);
  }
}

export function cooldown(header: string | null) {
  const now = Date.now();
  const retry =
    header && /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header ?? '');
  return Math.max(now + 15 * minute, Number.isFinite(retry) ? retry : 0);
}

// Only public, fixed-origin URLs. Limit decoded bytes even for chunked or gzip responses.
export async function readPublic(url: URL, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  const { status, headers, body } = response;
  if (headers.get('cf-mitigated') || status === 401 || status === 403) {
    await body?.cancel();
    throw new FeedError('access_blocked', Date.now() + 24 * 60 * minute);
  }
  if (status === 429 || (status === 503 && headers.has('retry-after'))) {
    await body?.cancel();
    throw new FeedError('rate_limited', cooldown(headers.get('retry-after')));
  }
  if (status !== 200 || !body) {
    await body?.cancel();
    throw new FeedError('http_' + status);
  }
  return readLimited(body);
}

export async function readLimited(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.length;
      if (bytes > maxBytes) throw new FeedError('oversized_body');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type Log = (event: string, fields: Record<string, unknown>) => void;

// Retained for offline comparisons with archived RSS/HTML runs only.
// Always revisit the entire visible feed. A cached item may first surface long
// after its publication timestamp. The durable seen set removes duplicates.
export async function readTimeline(
  account: PredictorAccount,
  window: FeedWindow,
  read: (url: URL) => Promise<string>,
  log: Log
): Promise<FeedRead> {
  const { handle, authorId } = account;
  if (!/^[a-zA-Z0-9_]{1,15}$/.test(handle)) throw new FeedError('invalid_handle');
  const path = '/' + handle + '/with_replies';
  const posts = new Map<string, FeedPost>();
  const previous = new Set(window.anchors);
  const anchors = new Set<string>();
  // The last response may itself have been stale. Reach the newest post
  // actually observed on that page, even if it predates the last request.
  const observed = window.anchors.length ? postedMillis(window.anchors[0]) : window.through;
  const boundary = Math.max(window.since, Math.min(window.through, observed));
  function merge(page: FeedPage) {
    let overlaps = false;
    let reached = false;
    for (const id of page.anchors) {
      const time = postedMillis(id);
      if (time >= window.until) continue;
      anchors.add(id);
      if (previous.has(id)) overlaps = true;
      if (time <= boundary) reached = true;
    }
    for (const post of page.posts) {
      const time = Date.parse(post.source.postedAt);
      if (time < window.since || time >= window.until) continue;
      const id = post.source.postId;
      // HTML recovery can omit the reply marker present in the overlapping RSS item.
      if (posts.get(id)?.isReply) post.isReply = true;
      posts.set(id, post);
    }
    return { overlaps, reached };
  }
  function result(): FeedRead {
    return {
      anchors: [...anchors].sort((a, b) => Number(BigInt(b) - BigInt(a))).slice(0, 20),
      posts: [...posts.values()].sort((a, b) => a.source.postedAt.localeCompare(b.source.postedAt)),
    };
  }

  let reason = 'no_overlap';
  try {
    const rss = parseRss(await read(new URL(path + '/rss', origin)), account);
    const { overlaps, reached } = merge(rss);
    if (overlaps || (!previous.size && reached)) return result();
  } catch (error) {
    if (error instanceof FeedError && error.pauseUntil) throw error;
    if (error instanceof Error && error.name === 'AbortError') throw error;
    reason = error instanceof FeedError ? error.message : 'rss_unavailable';
  }

  log('html_fallback', { authorId, reason });
  const url = new URL(path, origin);
  const cursors = new Set<string>();
  const rssIds = new Set(anchors);
  // A stale HTML cache can reach yesterday's checkpoint while leaving a
  // hole between the top of HTML and the bottom of this newer RSS page.
  let bridged = !rssIds.size;
  for (let i = 0; i < maxPages; i++) {
    const page = parseHtml(await read(new URL(url)), account);
    if (page.anchors.some((id) => rssIds.has(id))) bridged = true;
    const { overlaps, reached } = merge(page);
    if (overlaps || reached) {
      if (!bridged) throw new FeedError('disjoint_timelines');
      return result();
    }
    // A truncated or empty timeline is not evidence that a gap has been closed.
    if (!page.next || cursors.has(page.next)) throw new FeedError('incomplete_timeline');
    cursors.add(page.next);
    url.searchParams.set('cursor', page.next);
  }
  throw new FeedError('page_limit');
}
