import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ingest, POLL_MS, processJobs, type Dependencies } from './pipeline';
import { priorityStats } from '@prediction-club/shared/predictions';
import { emptyState, type Delivery, type Store } from './state';
import { FeedError } from './teapaw';

const start = Date.parse('2026-12-29T00:00:00Z');
const minute = 60_000;
const day = 1440 * minute;
const iso = (time: number) => new Date(time).toISOString();

function setup(minutes: number[]) {
  let now = start;
  const accounts = minutes.map((_, i) => ({ authorId: String(i + 1), handle: 'user' + i }));
  const intervals = new Map(accounts.map(({ authorId }, i) => [authorId, minutes[i]]));
  const reads = new Map<string, number>();
  const store: Store = { state: emptyState(), save() {} };
  store.state.priority = { matches: [] };
  const deps: Dependencies = {
    clubs: [{ clubSlug: 'club', accounts, matching: 'standard' }],
    intervals,
    now: () => now,
    signal: new AbortController().signal,
    log() {},
    async fetchPosts({ authorId }) {
      reads.set(authorId, (reads.get(authorId) ?? 0) + 1);
      return { posts: [], anchors: [] };
    },
    async discover() {
      assert.fail('unexpected research');
    },
    async validate() {
      assert.fail('unexpected validation');
    },
    async submit() {
      return { kind: 'logged' };
    },
  };
  return {
    deps,
    store,
    intervals,
    reads,
    scan(offset: number) {
      now = start + offset * minute;
      return ingest(store, deps);
    },
  };
}

test('new schedule polls 989 authors 7,259 times across a day with no held accounts', async () => {
  const { deps, store, reads, intervals, scan } = setup([
    ...Array(10).fill(20),
    ...Array(33).fill(40),
    ...Array(881).fill(240),
    ...Array(65).fill(1440),
    ...Array(11).fill(0),
  ]);
  let peak = 0;
  deps.log = (event, fields) => {
    if (event === 'scan') peak = Math.max(peak, Number(fields.reads));
  };
  await scan(0);
  assert.equal(reads.size, 0);
  for (let t = 5; t <= 1440; t += 5) {
    await scan(t);
    if (t === 720) store.state = structuredClone(store.state);
  }
  assert.equal(reads.size, 989);
  assert.equal(peak, 28);
  assert.equal(
    [...reads.values()].reduce((a, b) => a + b, 0),
    7259
  );
  for (const [id, minutes] of intervals)
    assert.equal(reads.get(id), minutes ? 1440 / minutes : undefined);
});

test('promotions stagger legacy cursors, retain progress, and preserve overdue and disabled reads', async () => {
  const { store, intervals, reads, scan } = setup(Array(10).fill(20));
  const progress = {
    activated: start - day,
    through: start - minute,
    pending: start - 1000,
    anchors: ['900'],
  };
  for (const id of intervals.keys())
    store.state.accounts[id] = { ...progress, nextPoll: start + 180 * minute };
  store.state.seen['900'] = start + minute;
  await scan(0);
  assert.equal(reads.size, 0);
  const cursor = store.state.accounts['1'];
  assert.deepEqual(cursor, { ...progress, nextPoll: start + POLL_MS, pollMinutes: 20 });
  assert.equal(store.state.seen['900'], start + minute);
  for (const [offset, expected] of [
    [5, 3],
    [10, 6],
    [15, 8],
    [20, 10],
  ]) {
    await scan(offset);
    assert.equal(reads.size, expected);
  }
  intervals.set('10', 0);
  intervals.set('1', 240);
  intervals.set('2', 240);
  intervals.set('3', 240);
  intervals.set('7', 240);
  await scan(25);
  assert.equal(reads.get('1'), 2); // already due before demotion
  assert.equal(cursor.nextPoll, start + 265 * minute);
  assert.equal(store.state.accounts['7'].nextPoll, start + 45 * minute);
  assert.equal(store.state.accounts['10'], undefined);
  await scan(600);
  assert.equal(reads.get('10'), 1);
  assert.equal(reads.get('1'), 3); // only one fetch after downtime
});

test('a change of priority cannot shorten a failed account retry or a global cooldown', async () => {
  const { store, deps, intervals, scan } = setup([240, 240]);
  const calls: string[] = [];
  deps.fetchPosts = async ({ authorId }) => {
    calls.push(authorId);
    if (calls.length === 1) throw new FeedError('rate_limited', start + 30 * minute);
    return { posts: [], anchors: [] };
  };
  await scan(0);
  await scan(5);
  intervals.set('1', 20);
  intervals.set('2', 20);
  await scan(25);
  assert.deepEqual(calls, ['1']);
  await scan(30);
  assert.deepEqual(calls, ['1', '2']);
  store.state = structuredClone(store.state);
  await scan(45);
  assert.deepEqual(calls, ['1', '2', '1']);
  assert.equal(store.state.accounts['1'].retryAfter, undefined);
  assert.equal(store.state.accounts['1'].nextPoll, start + 65 * minute);
});

test('new activity wakes dormant profiles across restarts, preserving a daily manual override', async () => {
  const { store, deps, scan, intervals } = setup([1440, 1440]);
  deps.pollOverrides = new Set(['2']);
  deps.fetchPosts = async (account) => ({
    posts: [
      { source: { ...account, postedAt: iso(start), postId: account.authorId }, text: 'GM!' },
    ],
    anchors: [],
  });
  await scan(0);
  await scan(5);
  await scan(10);
  store.state = structuredClone(store.state);
  deps.fetchPosts = async () => ({ posts: [], anchors: [] });
  await scan(245);
  assert.equal(store.state.accounts['1'].reactivated, true);
  assert.equal(store.state.accounts['1'].nextPoll, start + 485 * minute);
  assert.equal(store.state.accounts['2'].reactivated, undefined);
  assert.equal(store.state.accounts['2'].nextPoll, start + 1450 * minute);
  intervals.set('1', 240);
  await scan(250);
  assert.equal(store.state.accounts['1'].reactivated, undefined);
});

test('only logged receipts enter the rolling history, atomically with removing the submission', async () => {
  const { store, deps } = setup([20, 40]);
  deps.clubs.push({ ...deps.clubs[0], clubSlug: 'another' });
  function delivery(authorId: string, marketId: string, age: number, clubSlug = 'club'): Delivery {
    return {
      ends: start + day,
      prediction: {
        clubSlug,
        marketId,
        outcome: 'Yes',
        rulesDigest: '0'.repeat(64),
        forecast: 'Launch',
        matchKind: 'direct',
        rationale: 'Friday',
        source: {
          authorId,
          handle: 'user' + (Number(authorId) - 1),
          postId: String(age),
          postedAt: iso(start - age),
        },
      },
    };
  }
  store.state.outbox.push(
    delivery('1', '11', 5),
    delivery('1', '11', 10, 'another'),
    delivery('2', '11', 15),
    delivery('1', '12', 3),
    delivery('1', '13', 2),
    delivery('1', '14', 1),
    delivery('1', '15', day)
  );
  deps.submit = async (p) => {
    if (p.marketId === '13') return { kind: 'skip', reason: 'RULES_CHANGED' };
    if (p.marketId === '14') return { kind: 'retry', reason: 'WEB_UNAVAILABLE' };
    return { kind: 'logged' };
  };
  const saved: number[][] = [];
  store.save = () => saved.push([store.state.outbox.length, store.state.priority!.matches.length]);
  await processJobs(store, deps);
  assert.deepEqual(saved.slice(0, 3), [
    [6, 1],
    [5, 1],
    [4, 2],
  ]);
  assert.equal(store.state.outbox.length, 1);
  const history = structuredClone(store.state.priority!);
  assert.deepEqual(priorityStats(history, start), [
    { authorId: '1', count: 2, lastPredictionAt: iso(start - 3) },
    { authorId: '2', count: 1, lastPredictionAt: iso(start - 15) },
  ]);
  assert.deepEqual(priorityStats(history, start + 30 * day - 10), [
    { authorId: '1', count: 1, lastPredictionAt: iso(start - 3) },
  ]);
  assert.equal(history.matches.length, 1);
});

test('a backlog of older routine reads cannot displace due priority accounts', async () => {
  const { deps, store, scan } = setup([...Array(62).fill(240), 1440, 40, 20, 20]);
  const visits: string[] = [];
  deps.fetchPosts = async ({ authorId }) => {
    visits.push(authorId);
    return { posts: [], anchors: [] };
  };
  await scan(0);
  for (const [id, cursor] of Object.entries(store.state.accounts)) {
    cursor.nextPoll = start + (Number(id) < 63 ? 10 : id === '63' ? 5 : 15) * minute;
  }
  await scan(15);
  assert.equal(visits.length, 30);
  assert.deepEqual(visits.slice(0, 5), ['65', '66', '64', '63', '1']);
  await scan(20);
  await scan(25);
  assert.equal(new Set(visits).size, 66);
  assert.equal(visits.length, 66);
  await scan(35);
  assert.deepEqual(visits.slice(66), ['65', '66']);
});

test('independent recovery gives four simultaneous gaps fair turns, persists and preserves cadence', async () => {
  const { store, deps, scan } = setup(Array(5).fill(1440));
  const visits: string[] = [];
  const heads: string[] = [];
  deps.fetchPosts = async (account, window) => {
    const { authorId } = account;
    if (window.resumeOnly) {
      visits.push(authorId);
      assert.equal(window.recovery?.next, 'next');
      return { posts: [], anchors: ['3'] };
    }
    heads.push(authorId);
    return {
      posts: [
        {
          source: { ...account, postId: account.authorId, postedAt: iso(start) },
          text: 'Launch tomorrow!',
        },
      ],
      anchors: ['3'],
      recovery: {
        head: ['3'],
        next: 'next',
        recent: [],
        failures: 0,
        depth: 0,
        retryAfter: 0,
        until: window.until,
      },
    };
  };
  await scan(0);
  await scan(25);
  assert.equal(store.state.inbox.length, 5);
  store.state = structuredClone(store.state);
  for (const cursor of Object.values(store.state.accounts)) {
    assert.equal(cursor.recovery?.next, 'next');
    assert.equal(cursor.through, start);
    assert.equal(cursor.pending, undefined);
  }
  await scan(30);
  assert.equal(visits.length, 3);
  await scan(35);
  assert.equal(new Set(visits).size, 5);
  assert.equal(heads.length, 5);
  assert.equal(store.state.inbox.length, 5);
  for (const cursor of Object.values(store.state.accounts)) {
    assert.equal(cursor.recovery, undefined);
    assert.equal(cursor.pending, start + 25 * minute - 15000);
    assert.equal(cursor.nextPoll, start + 265 * minute);
  }
});

test('a continuation 429 persists without dropping recent posts or retrying the head', async () => {
  const { store, deps, scan } = setup([20, 20]);
  let calls = 0;
  deps.fetchPosts = async (account, window) => {
    calls++;
    if (window.resumeOnly) throw new FeedError('rate_limited', start + 60 * minute, 429);
    return {
      posts: [
        {
          source: { ...account, postId: account.authorId, postedAt: iso(start) },
          text: 'Launch tomorrow!',
        },
      ],
      anchors: [],
      recovery: {
        head: [],
        next: 'next',
        recent: [],
        depth: 0,
        until: window.until,
        failures: 0,
        retryAfter: 0,
      },
    };
  };
  await scan(0);
  await scan(10);
  await scan(15);
  store.state = structuredClone(store.state);
  await scan(40);
  assert.equal(calls, 3);
  assert.equal(store.state.inbox.length, 2);
  assert.equal(store.state.jsonPauseUntil, start + 60 * minute);
});

test('unending distinct cursors stop at twelve extra pages and preserve the last good window', async () => {
  const { store, deps, scan } = setup([1440]);
  let requests = 0;
  deps.fetchPosts = async (_, window) => {
    requests++;
    return {
      posts: [],
      anchors: [],
      recovery: {
        head: [],
        next: 'c' + requests,
        recent: [],
        depth: requests - 1,
        until: window.until,
        failures: 0,
        retryAfter: 0,
      },
    };
  };
  await scan(0);
  for (let t = 5; t <= 360; t += 5) await scan(t);
  assert.equal(requests, 13);
  assert.equal(store.state.accounts['1'].through, start);
  assert.equal(store.state.accounts['1'].pending, undefined);
  assert.equal(store.state.accounts['1'].recovery?.next, 'c13');
});

test('a permanently failing daily feed backs off independently and never loops 34 times a day', async () => {
  const { store, deps, scan } = setup([1440, 20]);
  let failures = 0;
  deps.fetchPosts = async ({ authorId }) => {
    if (authorId === '1') {
      failures++;
      throw new FeedError('forbidden', undefined, 403);
    }
    return { posts: [], anchors: [] };
  };
  await scan(0);
  for (let t = 5; t <= 1440; t += 5) await scan(t);
  assert.equal(failures, 6);
  assert.equal(store.state.jsonPauseUntil, undefined);
  assert.ok(store.state.accounts['2'].pending! > start + 1400 * minute);
});

test('48-hour replay keeps all active production tiers and one checkpoint through restart', async () => {
  const { store, reads, intervals, scan } = setup([
    ...Array(10).fill(20),
    ...Array(38).fill(40),
    ...Array(877).fill(240),
    ...Array(64).fill(1440),
    ...Array(11).fill(0),
  ]);
  for (let t = 0; t <= 2880; t += 5) {
    if (t === 1440) store.state = structuredClone(store.state);
    await scan(t);
  }
  assert.equal(reads.size, 989);
  assert.equal(
    [...reads.values()].reduce((a, b) => a + b, 0),
    14828
  );
  for (const [id, minutes] of intervals)
    assert.equal(reads.get(id), minutes ? 2880 / minutes : undefined);
});
