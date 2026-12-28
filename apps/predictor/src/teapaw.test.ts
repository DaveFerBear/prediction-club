import assert from 'node:assert/strict';
import test from 'node:test';
import { FeedError, readPublic, readTimeline, type FeedWindow } from './teapaw';
import { verifySource } from './verify-source';

const account = { handle: 'example', authorId: '2385' };
const profile = 'https://www.teapaw.org/example';
const now = Date.parse('2026-12-27T15:00:00Z');
const id = (minutes: number) => String(BigInt(now + minutes * 60_000 - 1288834974657) << 22n);
const window: FeedWindow = {
  since: now - 86_400_000,
  through: now - 40 * 60_000,
  until: now,
  anchors: [id(-50)],
};
const rss = (
  ...minutes: number[]
) => `<rss xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><link>${profile}</link>
  ${minutes
    .map(
      (m) => `<item><title>Forecast</title><link>${profile}/status/${id(m)}</link>
  <dc:creator>@example</dc:creator><description><![CDATA[<p>By June</p>]]></description></item>`
    )
    .join('')}</channel></rss>`;
const html = (minutes: number[], next?: string) => `<html><body>
  <a class="profile-card-username" href="/example">@example</a>
  <div class="timeline">
  ${minutes
    .map(
      (m) => `<div class="timeline-item" data-username="example">
  <a class="tweet-link" href="/example/status/${id(m)}"></a>
  <div class="tweet-body"><div class="tweet-content">By June</div></div></div>`
    )
    .join('')}
  ${next ? '<div class="show-more"><a href="?cursor=' + encodeURIComponent(next) + '">Older</a></div>' : ''}
  </div></body></html>`;

function replay(pages: (string | Error)[], range = window) {
  const urls: string[] = [];
  const events: string[] = [];
  const result = readTimeline(
    account,
    range,
    async (url) => {
      urls.push(url.href);
      const body = pages.shift();
      if (body instanceof Error) throw body;
      assert.ok(body);
      return body;
    },
    (event) => events.push(event)
  );
  return { result, urls, events };
}

test('an overlapping RSS feed includes late arrivals and filters both window boundaries', async () => {
  const { result, urls, events } = replay([rss(0, -3, -50, -60, -1440, -1441)]);
  const page = await result;
  assert.deepEqual(
    page.posts.map((p) => p.source.postId),
    [-1440, -60, -50, -3].map(id)
  );
  assert.deepEqual(urls, [profile + '/with_replies/rss']);
  assert.deepEqual(events, []);
});

test('HTML follows validated cursors through a blank page, fills the gap and deduplicates', async () => {
  const { result, urls, events } = replay([
    rss(-1, -3),
    html([-3, -13], 'x+y'),
    html([], 'older'),
    html([-30, -50]),
  ]);
  assert.deepEqual(
    (await result).posts.map((p) => p.source.postId),
    [-50, -30, -13, -3, -1].map(id)
  );
  assert.deepEqual(
    urls.map((u) => new URL(u).searchParams.get('cursor')),
    [null, null, 'x+y', 'older']
  );
  assert.deepEqual(events, ['html_fallback']);
});

test('HTML replaces corrupt and failed RSS but never accepts incomplete pagination', async () => {
  for (const bad of ['<rss>', new FeedError('http_500'), new Error('timeout')]) {
    const { result } = replay([bad, html([-1, -50])]);
    assert.equal((await result).posts.length, 2);
  }
  await assert.rejects(replay([rss(-1), html([-1])]).result, /incomplete_timeline/);
  await assert.rejects(replay([rss(-1), html([-45, -50])]).result, /disjoint_timelines/);
  await assert.rejects(
    replay([rss(-1), html([-1], 'a'), html([-2], 'a')]).result,
    /incomplete_timeline/
  );
  await assert.rejects(
    replay([rss(-1), ...Array.from({ length: 12 }, (_, i) => html([-i - 1], String(i)))]).result,
    /page_limit/
  );
});

test('gap recovery goes back to the previous visible post even when the last feed was cached', async () => {
  const { result, urls } = replay([rss(-1, -4), html([-1, -41], 'next'), html([-44, -50])]);
  assert.deepEqual(
    (await result).posts.map((p) => p.source.postId),
    [-50, -44, -41, -4, -1].map(id)
  );
  assert.equal(urls.length, 3);
});

test('challenges and rate limits are never retried via HTML', async (t) => {
  const target = new URL(profile);
  const signal = new AbortController().signal;
  const headers = { 'Retry-After': '3600' };
  const replies = [
    new Response('', { status: 429, headers }),
    new Response('', { status: 403 }),
    new Response('', { headers: { 'cf-mitigated': 'challenge' } }),
    new Response('a'.repeat(2 * 1024 * 1024 + 1)),
  ];
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers, undefined);
    return replies.shift();
  });
  for (const wait of [3600, 86400, 86400]) {
    const start = Date.now();
    await assert.rejects(
      readPublic(target, signal),
      (e: unknown) => e instanceof FeedError && (e.pauseUntil ?? 0) >= start + wait * 1000
    );
  }
  await assert.rejects(readPublic(target, signal), /oversized_body/);
  const { result, urls } = replay([new FeedError('rate_limited', now + 60_000), html([-50])]);
  await assert.rejects(result, /rate_limited/);
  assert.equal(urls.length, 1);
});

test('before delivery, verify exact ID, handle and pinned author and refuse reposts', async (t) => {
  const signal = new AbortController().signal;
  const source = { ...account, postId: id(-1), postedAt: new Date(now - 60_000).toISOString() };
  const author = { screen_name: 'Example', id: account.authorId };
  const tweet = { author, id: source.postId };
  const replies = [
    tweet,
    { ...tweet, id: id(-2) },
    { ...tweet, author: { ...author, id: '888' } },
    { ...tweet, author: { ...author, screen_name: 'Other' } },
    { ...tweet, reposted_by: { id: '7' } },
    null,
  ];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(url.href, 'https://api.fxtwitter.com/example/status/' + source.postId);
    return Response.json({ tweet: replies.shift() });
  });
  assert.equal(await verifySource(source, signal), null);
  for (let i = 0; i < 4; i++) assert.equal((await verifySource(source, signal))?.kind, 'skip');
  assert.equal((await verifySource(source, signal))?.kind, 'retry');
});
