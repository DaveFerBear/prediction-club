import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config';
import { FeedError, type FeedWindow } from './teapaw';
import { createJsonReader, probeJson, readJsonTimeline } from './teapaw-json';
import type { FeedPage } from './teapaw-parse';

const now = Date.parse('2026-12-31T17:00:00Z');
const minute = 60_000;
const account = { handle: 'elonmusk', authorId: '44196397' };
const key = 'tpk_' + 'b'.repeat(64);
const signal = new AbortController().signal;
const id = (age: number) => String(BigInt(now - age * minute - 1288834974657) << 22n);
const range: FeedWindow = {
  through: now - 40 * minute,
  since: now - 1440 * minute,
  until: now - 15_000,
  anchors: [id(53)],
};
function page(ages: number[], next?: string): FeedPage {
  return {
    next,
    anchors: ages.map(id),
    posts: ages.map((age) => ({
      source: { ...account, postId: id(age), postedAt: new Date(now - age * minute).toISOString() },
      text: 'Launch by Friday',
    })),
  };
}
async function replay(pages: (FeedPage | Error)[], window: FeedWindow = range) {
  const cursors: (string | undefined)[] = [];
  const result = await readJsonTimeline(account, window, async (_, cursor) => {
    cursors.push(cursor);
    const value = pages.shift();
    if (value instanceof Error) throw value;
    assert.ok(value);
    return value;
  });
  return { result, cursors };
}

test('rejects missing or malformed Search Pass keys without echoing them', () => {
  const env = {
    PREDICTOR_SERVICE_TOKEN: 'x'.repeat(32),
    PREDICTOR_CLUBS_JSON: '{"roster":"x-accounts"}',
    PREDICTOR_WEB_ORIGIN: 'https://club.example',
    OPENAI_API_KEY: 'test',
  };
  assert.throws(() => config(env), /Missing TEAPAW_API_KEY/);
  assert.throws(
    () => config({ ...env, TEAPAW_API_KEY: 'tpk_not-valid' }),
    /^Error: Invalid TeaPaw credential$/
  );
  assert.equal(config({ ...env, TEAPAW_API_KEY: key }).teapawApiKey, key);
});

test('preflight authenticates only at the fixed public profile endpoint and requires authored posts', async (t) => {
  const data = [
    { id: id(1), text: 'Hello', author: { id: account.authorId, username: account.handle } },
  ];
  const responses = [
    Response.json({ data, meta: { result_count: 1 } }),
    Response.json({ data: [], meta: { result_count: 0 } }),
  ];
  const calls = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.href, 'https://www.teapaw.org/api/users/elonmusk/with_replies');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + key);
    assert.equal(init.redirect, 'error');
    return responses.shift();
  });
  await probeJson(key, signal);
  await assert.rejects(probeJson(key, signal), /unexpected_profile/);
  await assert.rejects(
    createJsonReader(key, signal, () => {})({ ...account, handle: 'example/../../bad' }, range),
    /invalid_handle/
  );
  assert.equal(calls.mock.callCount(), 2);
});

test('safe failure diagnostics distinguish authentication, explicit wait, challenge and account denial', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(key));
  for (const [response, reason, minimum] of [
    [new Response(key, { status: 401 }), 'pass_required', 3600],
    [
      new Response(key, { status: 403, headers: { 'cf-mitigated': 'challenge' } }),
      'challenge',
      3600,
    ],
    [new Response(key, { status: 403 }), 'forbidden', 900],
    [Response.json({ errors: [{ code: 'upstream_forbidden' }] }, { status: 403 }), 'forbidden', 0],
    [new Response(key, { status: 429, headers: { 'retry-after': '8100' } }), 'rate_limited', 8100],
    [new Response(key, { status: 503, headers: { 'retry-after': '60' } }), 'maintenance', 900],
    [Response.json({ errors: [{ code: 'maintenance' }] }, { status: 503 }), 'maintenance', 900],
    [Response.json({ errors: [{ code: 'unavailable' }] }, { status: 503 }), 'http_503', 0],
    [new Response(key, { status: 404 }), 'http_404', 0],
    [new Response(key), 'invalid_json_page', 0],
    [new Response('a'.repeat(2 * 1024 * 1024 + 1)), 'oversized_body', 0],
  ] as const) {
    const before = Date.now();
    mock.mock.mockImplementation(async () => response);
    await assert.rejects(probeJson(key, signal), (err: unknown) => {
      assert.ok(err instanceof FeedError);
      assert.equal(err.message, reason);
      if (minimum) assert.ok((err.pauseUntil ?? 0) >= before + minimum * 1000);
      else assert.equal(err.pauseUntil, undefined);
      assert.ok(!JSON.stringify(err).includes(key));
      return true;
    });
  }
});

test('first page recovers late arrivals, respects cutoff and ignores newer-than-snapshot posts', async () => {
  const { result, cursors } = await replay([page([0, 2, 52, 53, 1440, 1441], 'no')]);
  assert.deepEqual(cursors, [undefined]);
  assert.deepEqual(
    result.posts.map((p) => p.source.postId),
    [1440, 53, 52, 2].map(id)
  );
  assert.equal(result.recovery, undefined);
});

test('continuations resume without repeating the first page, even after restart', async () => {
  const a = await replay([page([1, 5], 'a')]);
  assert.deepEqual(a.cursors, [undefined]);
  const b = await replay([page([5, 20], 'b')], {
    ...range,
    resumeOnly: true,
    recovery: structuredClone(a.result.recovery),
  });
  assert.deepEqual(b.cursors, ['a']);
  assert.equal(b.result.recovery?.next, 'b');
  const c = await replay([page([1, 5], 'z')], { ...range, recovery: b.result.recovery });
  assert.equal(c.result.recovery?.next, 'b');
  const d = await replay([page([45, 53], 'c')], {
    ...range,
    resumeOnly: true,
    recovery: c.result.recovery,
  });
  assert.deepEqual(d.cursors, ['b']);
  assert.equal(d.result.recovery, undefined);
  assert.deepEqual(d.result.anchors, [1, 5, 20, 45, 53].map(id));
});

test('a displaced head invalidates older cursors, and cursor loops fail closed', async () => {
  const a = await replay([page([5, 7], 'a')]);
  const b = await replay([page([1, 2], 'b')], { ...range, recovery: a.result.recovery });
  assert.equal(b.result.recovery?.next, 'b');
  const follow = { ...range, resumeOnly: true, recovery: b.result.recovery };
  await assert.rejects(replay([page([3, 5], 'b')], follow), /cursor_loop/);
  const c = await replay([page([])], follow);
  assert.equal(c.result.recovery, undefined);
  assert.deepEqual(c.cursors, ['b']);
});
