import {
  predictionId,
  predictionSchema,
  rulesDigest,
  MAX_SOURCE_AGE_MS,
  type PredictorClub,
  type PredictorAccount,
  type PredictionSubmission,
  type SourcePost,
} from '@prediction-club/shared/predictions';
import { AgentError, type AgentContext, type Proposal, type Review } from './agents';
import type { Job, Post, State, Store } from './state';
import type { Receipt } from './submit';

export interface Dependencies {
  clubs: PredictorClub[];
  now(): number;
  log: AgentContext['log'];
  fetchPosts(account: PredictorAccount, from: string, until: string): Promise<SourcePost[]>;
  discover(posts: Post[], job: Job, checkpoint: AgentContext['checkpoint']): Promise<Proposal[]>;
  validate(
    proposals: Proposal[],
    posts: Post[],
    job: Job,
    checkpoint: AgentContext['checkpoint']
  ): Promise<Review[]>;
  submit(prediction: PredictionSubmission): Promise<Receipt>;
  signal: AbortSignal;
}

const minute = 60_000;
export const POLL_MS = 5 * minute;
const iso = (time: number) => new Date(time).toISOString();

function defer(item: { failures?: number; retryAfter?: number }, now: number) {
  const failures = (item.failures ?? 0) + 1;
  item.failures = failures;
  item.retryAfter = now + Math.min(2 ** (failures - 1), 12) * POLL_MS;
}

function batchPosts(posts: Post[]): Job[] {
  const jobs: Job[] = [];
  let batch: Post[] = [];
  let size = 0;
  for (const post of posts.sort(
    (a, b) => Date.parse(a.source.postedAt) - Date.parse(b.source.postedAt)
  )) {
    const chars = JSON.stringify(post).length;
    if (
      batch.length &&
      (batch.length === 20 ||
        size + chars > 26_000 ||
        batch.some((row) => row.source.postId === post.source.postId))
    ) {
      jobs.push({ stage: 'discover', posts: batch });
      batch = [];
      size = 0;
    }
    batch.push(post);
    size += chars;
  }
  if (batch.length) jobs.push({ stage: 'discover', posts: batch });
  return jobs;
}

// Never expose a sibling proposal for the same source to Astra in one review.
function reviewJobs(posts: Post[], proposals: Proposal[]): Job[] {
  const batches: Proposal[][] = [];
  for (const p of proposals) {
    const batch = batches.find(
      (b) => b.length < 18 && !b.some((other) => other.postId === p.postId)
    );
    if (batch) batch.push(p);
    else batches.push([p]);
  }
  return batches.map((group) => ({
    stage: 'validate',
    proposals: group,
    posts: posts.filter((post) => group.some((p) => p.postId === post.source.postId)),
  }));
}

async function ingest({ state, save }: Store, deps: Dependencies) {
  const now = deps.now();
  const until = now - 15_000;
  const accounts = new Map<string, PredictorAccount>();
  for (const club of deps.clubs)
    for (const account of club.accounts) accounts.set(account.authorId, account);
  for (const [id, expires] of Object.entries(state.seen)) if (expires <= now) delete state.seen[id];
  for (const [key, call] of Object.entries(state.calls))
    if (call.ends <= now) delete state.calls[key];
  for (const id of Object.keys(state.accounts)) if (!accounts.has(id)) delete state.accounts[id];

  const posts: Post[] = [];
  for (const [id, account] of accounts) {
    deps.signal.throwIfAborted();
    const cursor = (state.accounts[id] ??= { activated: now, through: now });
    if (cursor.pending || until <= cursor.through) continue;
    const start = Math.max(cursor.activated, cursor.through - minute, now - MAX_SOURCE_AGE_MS);
    if (cursor.through < now - MAX_SOURCE_AGE_MS)
      deps.log('expired_window', { authorId: id, from: iso(cursor.through), until: iso(start) });
    let rows;
    try {
      rows = await deps.fetchPosts(account, iso(start), iso(until));
    } catch (error) {
      deps.signal.throwIfAborted();
      const http =
        error instanceof Error && /^X timeline HTTP \d{3}$/.test(error.message)
          ? error.message
          : 'X read failed';
      deps.log('source_error', { authorId: id, reason: http });
      continue;
    }
    const clubs = deps.clubs.filter((c) => c.accounts.some((a) => a.authorId === id));
    for (const post of rows) {
      const key = post.source.postId;
      if (state.seen[key]) continue;
      state.seen[key] = now + MAX_SOURCE_AGE_MS;
      // Reuse one analysis only for clubs that share the same interpretive guidance.
      const groups = new Map<string, string[]>();
      for (const club of clubs) {
        const guidance = club.guidance ?? '';
        const targets = groups.get(guidance) ?? [];
        targets.push(club.clubSlug);
        groups.set(guidance, targets);
      }
      for (const [guidance, targets] of groups)
        posts.push({ ...post, guidance: guidance || undefined, clubs: targets });
    }
    cursor.pending = until;
  }
  state.jobs.push(...batchPosts(posts));
  save();
  deps.log('scan', { accounts: accounts.size, inputs: posts.length, queued: state.jobs.length });
}

function decide(state: State, deps: Dependencies, post: Post, proposal: Proposal, review: Review) {
  const { source } = post;
  const { market, outcome, forecast } = proposal;
  const { decision, reason, explanation } = review;
  const evidence = {
    postId: source.postId,
    authorId: source.authorId,
    marketId: market.id,
    outcome,
    decision,
    reason,
    explanation,
  };
  deps.log('review', evidence);
  if (decision === 'reject') return;
  for (const club of deps.clubs) {
    if (
      !post.clubs.includes(club.clubSlug) ||
      !club.accounts.some((a) => a.authorId === source.authorId)
    )
      continue;
    const clubSlug = club.clubSlug;
    if (club.matching === 'strict' && decision !== 'direct') {
      deps.log('policy_skip', { clubSlug, ...evidence });
      continue;
    }
    const prediction = predictionSchema.parse({
      clubSlug,
      source,
      marketId: market.id,
      outcome,
      rulesDigest: rulesDigest(market),
      forecast,
      matchKind: decision,
      rationale: explanation,
    });
    const id = predictionId(prediction);
    const ends = Date.parse(market.end);
    if (Math.min(ends, Date.parse(source.postedAt) + MAX_SOURCE_AGE_MS) <= deps.now()) {
      deps.log('expired', { predictionId: id });
      continue;
    }
    const keys = [clubSlug + ':condition:' + market.conditionId];
    // Collapse multiple thresholds/deadlines for a single post within the event.
    if (market.eventId) keys.push(clubSlug + ':post:' + source.postId + ':event:' + market.eventId);
    const prior = keys.map((k) => state.calls[k]).find(Boolean);
    if (prior) {
      const event =
        prior.marketId !== market.id
          ? 'alternate'
          : prior.outcome === outcome
            ? 'repeat'
            : 'contradiction';
      deps.log(event, { predictionId: id, prior, outcome });
      continue;
    }
    for (const key of keys)
      state.calls[key] = { predictionId: id, outcome, marketId: market.id, ends };
    state.outbox.push({ prediction, ends });
    deps.log('proposal', {
      predictionId: id,
      ...prediction,
      marketQuestion: market.question,
      marketEnd: market.end,
    });
  }
}

type Result =
  | { kind: 'discovered'; proposals: Proposal[] }
  | { kind: 'validated'; proposals: Proposal[]; reviews: Review[] }
  | { kind: 'expired' }
  | { kind: 'failed'; error: AgentError };

async function evaluate({ save }: Store, deps: Dependencies, job: Job): Promise<Result> {
  const checkpoint = (value: unknown) => {
    job.saved = value;
    save();
  };
  if (job.posts.every((p) => Date.parse(p.source.postedAt) + MAX_SOURCE_AGE_MS <= deps.now()))
    return { kind: 'expired' };
  try {
    if (job.stage === 'discover')
      return { kind: 'discovered', proposals: await deps.discover(job.posts, job, checkpoint) };
    return {
      kind: 'validated',
      proposals: job.proposals,
      reviews: await deps.validate(job.proposals, job.posts, job, checkpoint),
    };
  } catch (error) {
    deps.signal.throwIfAborted();
    if (!(error instanceof AgentError)) throw error;
    return { kind: 'failed', error };
  }
}

function applyResult(state: State, deps: Dependencies, job: Job, result: Result) {
  const postIds = job.posts.map((p) => p.source.postId);
  switch (result.kind) {
    case 'discovered':
      state.jobs.push(...reviewJobs(job.posts, result.proposals));
      break;
    case 'validated':
      for (const [i, p] of result.proposals.entries()) {
        const post = job.posts.find((item) => item.source.postId === p.postId)!;
        decide(state, deps, post, p, result.reviews[i]);
      }
      break;
    case 'expired':
      deps.log('expired_batch', { postIds });
      break;
    case 'failed': {
      const { error } = result;
      deps.log('agent_error', {
        stage: job.stage,
        postIds,
        code: error.code,
        reason: error.message,
        runId: error.runId,
        retryable: error.retryable,
      });
      if (error.retryable) {
        defer(job, deps.now());
        return;
      }
      break;
    }
  }
  state.jobs.splice(state.jobs.indexOf(job), 1);
}

async function deliver({ state, save }: Store, deps: Dependencies) {
  for (const entry of [...state.outbox]) {
    deps.signal.throwIfAborted();
    const now = deps.now();
    const { prediction, ends } = entry;
    const id = predictionId(prediction);
    const enabled = deps.clubs.some(
      (c) =>
        c.clubSlug === prediction.clubSlug &&
        (prediction.matchKind === 'direct' || c.matching !== 'strict') &&
        c.accounts.some((a) => a.authorId === prediction.source.authorId)
    );
    const expired =
      ends <= now || Date.parse(prediction.source.postedAt) + MAX_SOURCE_AGE_MS <= now;
    if (enabled && !expired && (entry.retryAfter ?? 0) > now) continue;
    const result =
      !enabled || expired
        ? { kind: 'skip', reason: expired ? 'expired' : 'disabled' }
        : await deps.submit(prediction);
    deps.log('submission', { predictionId: id, ...result });
    if (result.kind === 'retry') {
      defer(entry, now);
    } else {
      // Keep a pending claim through retries. A rejected submission must not
      // suppress a later, valid forecast on the same condition.
      if (result.kind === 'skip') {
        for (const [key, call] of Object.entries(state.calls)) {
          if (call.predictionId === id) delete state.calls[key];
        }
      }
      state.outbox.splice(state.outbox.indexOf(entry), 1);
    }
    save();
  }
}

export async function poll(store: Store, deps: Dependencies) {
  const { state, save } = store;
  await ingest(store, deps);
  // Fixed waves bound concurrency and cost. Always process previous work first.
  for (let wave = 0; wave < 4; wave++) {
    deps.signal.throwIfAborted();
    const jobs = state.jobs.filter((j) => (j.retryAfter ?? 0) <= deps.now()).slice(0, 4);
    if (!jobs.length) break;
    // Apply simultaneous reviews in source order, independent of response timing.
    const results = await Promise.all(jobs.map((job) => evaluate(store, deps, job)));
    jobs.forEach((job, i) => applyResult(state, deps, job, results[i]));
    save();
  }
  await deliver(store, deps);
  const busy = new Set(state.jobs.flatMap((j) => j.posts.map((p) => p.source.authorId)));
  for (const d of state.outbox) busy.add(d.prediction.source.authorId);
  for (const [id, cursor] of Object.entries(state.accounts)) {
    if (cursor.pending && !busy.has(id)) {
      cursor.through = cursor.pending;
      delete cursor.pending;
    }
  }
  save();
  deps.log('poll_complete', { jobs: state.jobs.length, submissions: state.outbox.length });
}
