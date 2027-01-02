import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PredictionSubmission, PredictorClub } from '@prediction-club/shared/predictions';
import { FAN_ROSTER, loadRoster } from '@prediction-club/shared/predictions';
import { FeedError } from './teapaw';
import { AgentError, type Proposal } from './agents';
import { emptyState, openStore } from './state';
import { ingest, processJobs, POLL_MS, type Dependencies } from './pipeline';
import { createSubmitter, submissionUrl } from './submit';

const start = Date.parse('2026-12-20T00:00:00Z');
const author = { authorId: '24', handle: 'author' };
const club: PredictorClub = { clubSlug: 'club', accounts: [author], matching: 'standard' };
const post = {
  source: { ...author, postId: '27', postedAt: new Date(start + 120000).toISOString() },
  text: 'Launch by Friday',
};
function proposal(id: string, marketId = '8'): Proposal {
  return {
    postId: id,
    forecast: post.text,
    kind: 'direct',
    basis: 'By Friday',
    outcome: 'Yes',
    market: {
      id: marketId,
      question: 'Launch by Friday?',
      rules: 'Debut',
      outcomes: ['Yes', 'No'],
      end: '2026-12-26T00:00:00Z',
      listed: '2026-11-01T00:00:00Z',
      conditionId: '0x' + marketId.padStart(64, '0'),
    },
  };
}
const direct = { decision: 'direct', reason: 'aligned', explanation: 'Friday' } as const;
function setup(clubs = [club]) {
  let now = start;
  const logs: string[] = [];
  const submissions: PredictionSubmission[] = [];
  const deps: Dependencies = {
    clubs,
    intervals: new Map(clubs.flatMap((c) => c.accounts.map((a) => [a.authorId, 5] as const))),
    signal: new AbortController().signal,
    now: () => now,
    log(event, fields) {
      logs.push(JSON.stringify({ event, ...fields }));
    },
    async fetchPosts() {
      return { posts: [post], anchors: [] };
    },
    async discover(posts) {
      return posts.map((p) => proposal(p.source.postId));
    },
    async validate(proposals) {
      return proposals.map(() => direct);
    },
    async submit(p) {
      submissions.push(p);
      return { kind: 'logged' };
    },
  };
  const store = { state: emptyState(), save() {} };
  return {
    store,
    logs,
    submissions,
    deps,
    tick: async () => {
      await ingest(store, deps);
      await processJobs(store, deps);
      now += POLL_MS;
    },
    advance: () => {
      now += POLL_MS;
    },
  };
}

test('starts now, skips overlapping posts and shares research across compatible clubs', async () => {
  const { tick, deps, submissions } = setup([
    club,
    { ...club, clubSlug: 'strict', matching: 'strict' },
    { ...club, clubSlug: 'third' },
  ]);
  let reads = 0;
  let research = 0;
  deps.fetchPosts = async () => {
    reads++;
    return { posts: [post, post], anchors: [] };
  };
  deps.discover = async (posts) => {
    research++;
    assert.equal(posts.length, 1);
    return [proposal('27')];
  };
  deps.validate = async () => [{ ...direct, decision: 'inferred', reason: 'grounded_proxy' }];
  await tick();
  assert.equal(reads, 0);
  await tick();
  await tick();
  assert.equal(reads, 2);
  assert.equal(research, 1);
  assert.deepEqual(
    submissions.map((p) => p.clubSlug),
    ['club', 'third']
  );
  assert.equal(submissions[0].matchKind, 'inferred');
});

test('different guidance for one account keeps source attribution and routing separate', async () => {
  const { tick, deps, submissions } = setup([
    club,
    { ...club, clubSlug: 'another', guidance: 'different' },
  ]);
  deps.discover = async (posts) => {
    assert.equal(posts.length, 1);
    return [proposal('27', posts[0].guidance ? '9' : '8')];
  };
  await tick();
  await tick();
  assert.deepEqual(
    submissions.map((p) => [p.clubSlug, p.marketId]),
    [
      ['club', '8'],
      ['another', '9'],
    ]
  );
});

test('failed pages leave their cursor intact, other sources progress and rejected reviews stop', async () => {
  const { tick, store, deps, submissions } = setup([
    { ...club, accounts: [author, { authorId: '12', handle: 'second' }] },
  ]);
  deps.fetchPosts = async (account) => {
    if (account.authorId === '12') throw new Error('rate limited');
    return { posts: [post], anchors: [] };
  };
  deps.validate = async () => [{ decision: 'reject', reason: 'timing', explanation: 'Late' }];
  await tick();
  await tick();
  assert.equal(store.state.accounts['12'].through, start);
  assert.ok(store.state.accounts['24'].through > start);
  assert.deepEqual(submissions, []);
  assert.equal(store.state.jobs.length, 0);
});

test('Astra sees one proposal per post, contradictions and sibling deadlines are logged once', async () => {
  const { tick, deps, logs, submissions } = setup();
  deps.fetchPosts = async () => ({
    posts: [post, { ...post, source: { ...post.source, postId: '28' } }],
    anchors: [],
  });
  deps.discover = async () =>
    ['8', '9', '10'].map((id, i) => {
      const p = proposal(i === 2 ? '28' : '27', i === 2 ? '8' : id);
      p.market.eventId = '7';
      if (i === 2) p.outcome = 'No';
      return p;
    });
  deps.validate = async (ps) => {
    assert.equal(new Set(ps.map((p) => p.postId)).size, ps.length);
    return ps.map(() => direct);
  };
  await tick();
  await tick();
  assert.deepEqual(
    submissions.map((p) => p.marketId),
    ['8']
  );
  assert.match(logs.join(' '), /contradiction/);
  assert.match(logs.join(' '), /alternate/);
});

test('session and exact submission survive restarts without advancing the cursor early', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'predictor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { deps, advance } = setup();
  let research = 0;
  const bodies: string[] = [];
  deps.discover = async (posts, job, checkpoint) => {
    research++;
    if (!job.saved) {
      checkpoint({ id: 'session' });
      throw new AgentError('Transient', true);
    }
    assert.deepEqual(job.saved, { id: 'session' });
    return [proposal('27')];
  };
  deps.submit = async (p) => {
    bodies.push(JSON.stringify(p));
    return bodies.length === 1 ? { kind: 'retry', reason: 'timeout' } : { kind: 'logged' };
  };
  async function cycle() {
    const store = openStore(dir);
    await ingest(store, deps);
    await processJobs(store, deps);
    advance();
    return openStore(dir).state;
  }
  await cycle();
  assert.equal((await cycle()).accounts['24'].through, start);
  const waiting = await cycle();
  assert.equal(waiting.accounts['24'].through, start);
  assert.equal(waiting.outbox.length, 1);
  const done = await cycle();
  assert.ok(done.accounts['24'].through > start);
  assert.equal(done.outbox.length, 0);
  assert.equal(research, 2);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
});

test('a rejected submission leaves its condition open for a later valid post', async () => {
  const { tick, store, deps, submissions } = setup();
  await tick();
  const submit = deps.submit;
  deps.submit = async () => ({ kind: 'skip', reason: 'RULES_CHANGED' });
  await tick();
  assert.deepEqual(store.state.calls, {});
  deps.fetchPosts = async () => ({
    posts: [{ ...post, source: { ...post.source, postId: '28' } }],
    anchors: [],
  });
  deps.submit = submit;
  await tick();
  assert.deepEqual(
    submissions.map((p) => p.source.postId),
    ['28']
  );
});

test('submits only to the configured web origin and requires a matching LOGGED receipt', async (t) => {
  for (const url of ['http://web.example', 'https://host/path', 'https://pass@host'])
    assert.throws(() => submissionUrl(url));
  const { tick, deps, submissions } = setup();
  await tick();
  await tick();
  const submit = createSubmitter('https://web.example', 'a'.repeat(32), deps.signal);
  const replies = [
    Response.json({ success: true, data: { status: 'LOGGED', predictionId: 'other' } }),
    Response.json({ success: false, error: { code: 'RULES_CHANGED' } }, { status: 409 }),
    Response.json({
      success: true,
      data: { status: 'LOGGED', predictionId: 'predictor:club:27:8' },
    }),
  ];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.href, 'https://web.example/api/internal/predictions');
    assert.equal(init.redirect, 'error');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + 'a'.repeat(32));
    return replies.shift();
  });
  for (const kind of ['retry', 'skip', 'logged'])
    assert.equal((await submit(submissions[0])).kind, kind);
});

test('a full day staggers all eligible accounts and does no research on empty reads', async () => {
  const { clubs, intervals, total } = loadRoster(FAN_ROSTER);
  assert.equal(total, 1000);
  const { store, deps, advance } = setup(clubs);
  deps.intervals = intervals;
  const counts = new Map<string, number>();
  let reads = 0,
    peak = 0;
  deps.fetchPosts = async ({ authorId }) => {
    counts.set(authorId, (counts.get(authorId) ?? 0) + 1);
    reads++;
    return { posts: [], anchors: ['123'] };
  };
  deps.discover = async () => assert.fail('no new posts');
  await ingest(store, deps);
  assert.equal(reads, 0);
  for (let i = 0; i < 288; i++) {
    advance();
    reads = 0;
    await ingest(store, deps);
    await processJobs(store, deps);
    peak = Math.max(peak, reads);
  }
  assert.equal(counts.size, intervals.size);
  for (const [id, frequency] of intervals) assert.equal(counts.get(id), 1440 / frequency);
  assert.ok(peak <= 25);
  assert.equal(
    [...counts.values()].reduce((a, b) => a + b, 0),
    6779
  );
});

test('a persisted cooldown halts the entire reader and leaves source progress untouched', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'predictor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { deps, advance } = setup([
    { ...club, accounts: [author, { authorId: '12', handle: 'second' }] },
  ]);
  let requests = 0;
  deps.fetchPosts = async () => {
    requests++;
    throw new FeedError('rate_limited', deps.now() + 3600_000);
  };
  for (let i = 0; i < 4; i++) {
    await ingest(openStore(dir), deps);
    advance();
  }
  const { state } = openStore(dir);
  assert.equal(requests, 1);
  assert.equal(state.accounts['24'].through, start);
  assert.equal(state.accounts['12'].through, start);
  assert.equal(state.jsonPauseUntil, start + POLL_MS + 3600_000);
});

test('pending model work cannot block new reads or lose posts on restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'predictor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { deps, advance } = setup();
  const store = openStore(dir);
  await ingest(store, deps);
  advance();
  await ingest(store, deps);
  let resolve!: (value: Proposal[]) => void;
  const promise = new Promise<Proposal[]>((done) => {
    resolve = done;
  });
  deps.discover = () => promise;
  const running = processJobs(store, deps);
  advance();
  deps.fetchPosts = async () => ({
    posts: [
      post,
      { ...post, text: 'GM!', source: { ...post.source, postId: '28' } },
      { ...post, source: { ...post.source, postId: '29' } },
    ],
    anchors: ['29', '28', '27'],
  });
  await ingest(store, deps);
  resolve([]);
  await running;
  const resumed = openStore(dir);
  assert.deepEqual(
    resumed.state.inbox.map((p) => p.source.postId),
    ['29']
  );
  assert.deepEqual(resumed.state.accounts['24'].anchors, ['29', '28', '27']);
  assert.equal(resumed.state.accounts['24'].through, start);
  let processed = 0;
  deps.discover = async (posts) => {
    processed += posts.length;
    return [];
  };
  await processJobs(resumed, deps);
  advance();
  await ingest(resumed, deps);
  await processJobs(resumed, deps);
  assert.equal(processed, 1);
  assert.equal(resumed.state.inbox.length, 0);
  assert.equal(resumed.state.accounts['24'].pending, undefined);
});

test('a dormant profile with renewed activity returns to four-hour reads', async () => {
  const { store, deps, advance } = setup();
  deps.intervals = new Map([[author.authorId, 1440]]);
  await ingest(store, deps);
  advance();
  await ingest(store, deps);
  assert.equal(store.state.accounts[author.authorId].nextPoll, deps.now() + 4 * 3600_000);
  for (let i = 0; i < 288; i++) advance();
  deps.discover = async () => assert.fail('stale inbox sent to model');
  await processJobs(store, deps);
  assert.equal(store.state.inbox.length, 0);
});
