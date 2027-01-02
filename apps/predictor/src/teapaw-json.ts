import { setTimeout as sleep } from 'node:timers/promises';
import type { PredictorAccount } from '@prediction-club/shared/predictions';
import {
  cooldown,
  FeedError,
  readLimited,
  type FeedRead,
  type FeedWindow,
  type Recovery,
} from './teapaw';
import { postedMillis, type FeedPage } from './teapaw-parse';
import { parseJsonPage } from './teapaw-json-parse';

const minute = 60_000;
type Log = (event: string, fields: Record<string, unknown>) => void;
type RequestPage = (account: PredictorAccount, cursor?: string) => Promise<FeedPage>;

// Credentials stay on one fixed HTTPS origin. Never report response bodies,
// exception messages, cursor values or request URLs.
async function requestPage(
  apiKey: string,
  signal: AbortSignal,
  account: PredictorAccount,
  cursor?: string
): Promise<FeedPage> {
  if (!/^[A-Za-z0-9_]{1,15}$/.test(account.handle)) throw new FeedError('invalid_handle');
  const url = new URL('https://www.teapaw.org/api/users/' + account.handle + '/with_replies');
  if (cursor) url.searchParams.set('cursor', cursor);
  const { body, headers, status } = await fetch(url, {
    headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  const retry = headers.get('retry-after');
  const challenge = headers.has('cf-mitigated');
  if (challenge || status !== 200 || !body) {
    // Only a documented profile-specific denial is safe to localize. A
    // challenge, maintenance page or unknown denial belongs to the provider.
    let code: unknown;
    if (
      !challenge &&
      body &&
      (status === 403 || status === 503) &&
      headers.get('content-type')?.includes('application/json')
    ) {
      try {
        code = JSON.parse(await readLimited(body))?.errors?.[0]?.code;
      } catch {
        // Malformed responses keep the conservative provider-wide backoff.
      }
    } else {
      await body?.cancel();
    }
    if (challenge || status === 401)
      throw new FeedError(
        challenge ? 'challenge' : 'pass_required',
        Math.max(Date.now() + 60 * minute, cooldown(retry)),
        status
      );
    if (status === 429 || (status === 503 && (code !== 'unavailable' || retry)))
      throw new FeedError(status === 429 ? 'rate_limited' : 'maintenance', cooldown(retry), status);
    // TeaPaw also returns a structured 403 when the upstream denies one profile.
    if (status === 403) {
      throw new FeedError(
        'forbidden',
        ['upstream_forbidden', 'suspended', 'protected', 'not_found'].includes(String(code)) &&
          !retry
          ? undefined
          : cooldown(retry),
        status
      );
    }
    throw new FeedError('http_' + status, undefined, status);
  }
  const raw = await readLimited(body);
  try {
    return parseJsonPage(raw, account);
  } catch (error) {
    throw new FeedError(
      error instanceof Error && error.message === 'TeaPaw author mismatch'
        ? 'unexpected_profile'
        : 'invalid_json_page',
      undefined,
      status
    );
  }
}

// Deployment preflight never enqueues a post, calls an agent or advances a checkpoint.
export async function probeJson(apiKey: string, signal: AbortSignal) {
  const account = { handle: 'elonmusk', authorId: '44196397' };
  const page = await requestPage(apiKey, signal, account);
  if (!page.posts.length) throw new FeedError('unexpected_profile');
}

export function createJsonReader(apiKey: string, signal: AbortSignal, log: Log) {
  let next = 0;
  const read: RequestPage = async (account, cursor) => {
    const start = Math.max(next, Date.now());
    next = start + 8_000;
    if (start > Date.now()) await sleep(start - Date.now(), undefined, { signal });
    signal.throwIfAborted();
    log('json_request', { authorId: account.authorId, page: cursor ? 'recovery' : 'head' });
    return requestPage(apiKey, signal, account, cursor);
  };
  return (account: PredictorAccount, window: FeedWindow) => readJsonTimeline(account, window, read);
}

// One request per task. Only a complete chain advances the last good window.
// The scheduler runs older pages separately, after time-sensitive reads.
export async function readJsonTimeline(
  account: PredictorAccount,
  window: FeedWindow,
  read: RequestPage
): Promise<FeedRead> {
  const prior = window.recovery;
  const continuation = window.resumeOnly ? prior : undefined;
  if (window.resumeOnly && !continuation) throw new FeedError('missing_cursor');
  const page = await read(account, continuation?.next);
  const posts = page.posts
    .filter(({ source }) => {
      const time = Date.parse(source.postedAt);
      return time >= window.since && time < window.until;
    })
    .sort((a, b) => a.source.postedAt.localeCompare(b.source.postedAt));

  const previous = new Set(window.anchors);
  const observed = window.anchors.length ? postedMillis(window.anchors[0]) : window.through;
  const boundary = Math.max(window.since, Math.min(window.through, observed));
  const ids = page.anchors.filter((id) => postedMillis(id) < window.until);
  const anchors = [...new Set([...(continuation?.head ?? []), ...ids])].slice(0, 20);
  if (!page.next || ids.some((id) => previous.has(id) || postedMillis(id) <= boundary))
    return { posts, anchors };

  if (continuation) {
    if (page.next === continuation.next || continuation.recent.includes(page.next))
      throw new FeedError('cursor_loop');
    const recovery: Recovery = {
      ...continuation,
      next: page.next,
      head: anchors,
      recent: [...continuation.recent, continuation.next].slice(-3),
      depth: continuation.depth + 1,
      failures: 0,
      retryAfter: 0,
    };
    return { posts, anchors, recovery };
  }
  // If a burst displaced the prior head, using its cursor could skip posts.
  const linked =
    prior?.next &&
    (prior.head.some((id) => ids.includes(id)) || (!prior.head.length && prior.next === page.next));
  const recovery: Recovery = {
    head: linked
      ? [...new Set([...anchors, ...prior.head])]
          .sort((a, b) => Number(BigInt(b) - BigInt(a)))
          .slice(0, 20)
      : anchors,
    until: window.until,
    next: linked ? prior.next : page.next,
    recent: linked ? prior.recent : [],
    depth: prior?.depth ?? 0,
    retryAfter: prior?.retryAfter ?? 0,
    failures: prior?.failures ?? 0,
  };
  return { posts, anchors, recovery };
}
