import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchPosts } from './x';

const account = { authorId: '123', handle: 'example' };
const start = '2026-12-25T23:00:00.000Z';
const end = '2026-12-25T23:05:00.000Z';
const read = (signal = new AbortController().signal) =>
  fetchPosts(account, start, end, 'private-token', signal);
const tweet = { id: '1900000000000000123', author_id: '123', created_at: start, text: 'original' };

test('X reads the complete window in order with exact IDs, replies, quotes and no reposts', async (t) => {
  const reply = {
    ...tweet,
    id: '1900000000000000124',
    text: 'reply',
    referenced_tweets: [{ type: 'replied_to', id: '111' }],
  };
  const pages = [
    {
      data: [
        { ...tweet, id: '17', created_at: end },
        { ...tweet, id: '16', referenced_tweets: [{ type: 'retweeted', id: '112' }] },
        reply,
      ],
      meta: { result_count: 3, next_token: 'next' },
    },
    {
      data: [
        reply,
        {
          ...tweet,
          note_tweet: { text: 'complete post' },
          referenced_tweets: [{ type: 'quoted', id: '111' }],
        },
      ],
      meta: { result_count: 2 },
      includes: {
        tweets: [{ id: '111', text: 'truncated', note_tweet: { text: 'complete quote' } }],
      },
    },
  ];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, 'https://api.x.com/2/users/123/tweets');
    assert.equal(url.searchParams.get('start_time'), start);
    assert.equal(url.searchParams.get('end_time'), end);
    assert.equal(url.searchParams.get('exclude'), 'retweets');
    assert.equal(url.searchParams.get('pagination_token'), pages.length === 2 ? null : 'next');
    assert.equal(url.searchParams.get('expansions'), 'referenced_tweets.id');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer private-token');
    assert.ok(init.signal);
    return Response.json(pages.shift());
  });
  assert.deepEqual(await read(), [
    {
      source: { ...account, postId: tweet.id, postedAt: start },
      text: 'complete post',
      quote: 'complete quote',
    },
    { source: { ...account, postId: reply.id, postedAt: start }, text: 'reply' },
  ]);
  assert.equal(pages.length, 0);
});

test('X accepts an empty timeline and explicitly missing quote hydration', async (t) => {
  const pages = [
    { meta: { result_count: 0 } },
    {
      meta: { result_count: 1 },
      data: [{ ...tweet, referenced_tweets: [{ id: '111', type: 'quoted' }] }],
      errors: [{ resource_type: 'tweet', resource_id: '111' }],
    },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json(pages.shift()));
  assert.deepEqual(await read(), []);
  assert.deepEqual(await read(), [
    { source: { ...account, postId: tweet.id, postedAt: start }, text: 'original' },
  ]);
});

test('X supports the renamed post fields when the API rejects tweet.fields', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const params = new URL(input).searchParams;
    if (params.has('tweet.fields')) return new Response(null, { status: 400 });
    assert.equal(params.get('post.fields'), 'created_at,note_post');
    return Response.json({
      data: [
        {
          ...tweet,
          note_post: { text: 'long' },
          referenced_posts: [{ type: 'quoted', id: '111' }],
        },
      ],
      includes: { posts: [{ id: '111', text: 'quote' }] },
      meta: { result_count: 1 },
    });
  });
  const [post] = await read();
  assert.equal(post.quote, 'quote');
  assert.equal(post.text, 'long');
});

test('X never returns a partial window on an invalid page, wrong author, rate limit or pagination loop', async (t) => {
  const partial = { data: [tweet], meta: { result_count: 1, next_token: 'next' } };
  const responses = [
    Response.json({ meta: { result_count: 1 } }),
    Response.json({ data: [{ ...tweet, author_id: '124' }], meta: { result_count: 1 } }),
    Response.json({ errors: [{ title: 'bad' }], meta: { result_count: 0 } }),
    Response.json(partial),
    Response.json(partial),
    Response.json(partial),
    new Response('private-token', { status: 429 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await assert.rejects(read(), /Invalid X timeline/);
  await assert.rejects(read(), /author mismatch/);
  await assert.rejects(read(), /Incomplete X timeline/);
  await assert.rejects(read(), /pagination did not complete/);
  await assert.rejects(read(), { message: 'X timeline HTTP 429' });
  await assert.rejects(read(AbortSignal.abort()), { name: 'AbortError' });
});

test('X refuses to mark a potentially truncated 3,200-post history as complete', async (t) => {
  let offset = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const data = Array.from({ length: 100 }, () => ({ ...tweet, id: String(++offset) }));
    return Response.json({
      data,
      meta: { result_count: data.length, next_token: offset < 3200 ? String(offset) : undefined },
    });
  });
  await assert.rejects(read(), /history limit/);
  assert.equal(offset, 3200);
});
