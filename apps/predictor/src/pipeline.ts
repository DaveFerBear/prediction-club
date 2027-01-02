import {
  predictionId,
  predictionSchema,
  rulesDigest,
  MAX_SOURCE_AGE_MS,
  type PredictorClub,
  type PredictorAccount,
  type PredictionSubmission,
} from '@prediction-club/shared/predictions';
import { AgentError, type AgentContext, type Proposal, type Review } from './agents';
import type { Job, Post, State, Store } from './state';
import { isCandidate } from './candidates';
import { POLL_MS, recordLogged, schedule } from './poll-schedule';
import { FeedError, type FeedRead, type FeedWindow } from './teapaw';
import type { Receipt } from './submit';

export interface Dependencies {
  clubs: PredictorClub[];
  now(): number;
  log: AgentContext['log'];
  intervals: ReadonlyMap<string, number>;
  pollOverrides?: ReadonlySet<string>;
  fetchPosts(account: PredictorAccount, window: FeedWindow): Promise<FeedRead>;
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
export { POLL_MS };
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

const maxReads = 30;
const scanBudget = POLL_MS - 30_000;
// 33 request starts fit the scan budget at an eight-second spacing.
const recoveryPagesPerScan = 3;

export async function ingest({ state, save }: Store, deps: Dependencies) {
  const now = deps.now();
  const accounts = new Map<string, { account: PredictorAccount; clubs: PredictorClub[] }>();
  for (const club of deps.clubs) {
    for (const account of club.accounts) {
      if (!deps.intervals.get(account.authorId)) continue;
      const group = accounts.get(account.authorId) ?? { account, clubs: [] };
      group.clubs.push(club);
      accounts.set(account.authorId, group);
    }
  }
  for (const [id, expires] of Object.entries(state.seen)) if (expires <= now) delete state.seen[id];
  for (const [key, call] of Object.entries(state.calls))
    if (call.ends <= now) delete state.calls[key];
  for (const id of Object.keys(state.accounts)) if (!accounts.has(id)) delete state.accounts[id];

  // Distribute each frequency independently across five-minute ticks.
  // Each account can be polled at most once per scan, including after downtime.
  const slots = new Map<number, number>();
  const due = [];
  const continuations = [];
  for (const [id, group] of accounts) {
    const cursor = (state.accounts[id] ??= { activated: now, through: now });
    const configured = deps.intervals.get(id)!;
    const dormant = configured === 1440 && !deps.pollOverrides?.has(id);
    if (!dormant) delete cursor.reactivated;
    const minutes = cursor.reactivated ? 240 : configured;
    const index = slots.get(minutes) ?? 0;
    slots.set(minutes, index + 1);
    const scheduled = schedule(cursor, minutes, index, now);
    const task = { ...group, cursor, minutes, scheduled, dormant };
    if (scheduled <= now) due.push({ ...task, resumeOnly: false });
    else if (cursor.recovery?.next && cursor.recovery.retryAfter <= now && !cursor.retryAfter)
      continuations.push({ ...task, scheduled: cursor.recovery.retryAfter, resumeOnly: true });
  }
  // An older four-hour backlog must not defer a due 20- or 40-minute feed.
  // Keep regular and daily feeds together in age order so neither can starve.
  due.sort(
    (a, b) => Math.min(a.minutes, 240) - Math.min(b.minutes, 240) || a.scheduled - b.scheduled
  );
  let reads = 0,
    inputs = 0,
    filtered = 0;
  // Continue the oldest eligible gaps after normal polling, at most once
  // per author per tick. A large daily feed needn't wait another 24 hours.
  continuations.sort((a, b) => a.scheduled - b.scheduled);
  const work = [...due.slice(0, maxReads), ...continuations.slice(0, recoveryPagesPerScan)];
  for (const { account, clubs, cursor, minutes, dormant, scheduled, resumeOnly } of work) {
    deps.signal.throwIfAborted();
    const start = deps.now();
    if (start - now >= scanBudget || (state.jsonPauseUntil ?? 0) > start) break;
    const { authorId } = account;
    const through = cursor.pending ?? cursor.through;
    const since = Math.max(cursor.activated, start - MAX_SOURCE_AGE_MS);
    const until = resumeOnly ? cursor.recovery!.until : start - 15_000;
    if (resumeOnly && until <= since) {
      delete cursor.recovery;
      deps.log('expired_window', { authorId, from: iso(through), until: iso(since) });
      continue;
    }
    if (!resumeOnly && through < since)
      deps.log('expired_window', { authorId, from: iso(through), until: iso(since) });
    if (!resumeOnly) reads++;
    let page: FeedRead;
    try {
      page = await deps.fetchPosts(account, {
        since,
        through,
        until,
        anchors: cursor.anchors ?? [],
        recovery: cursor.recovery,
        resumeOnly,
      });
    } catch (error) {
      deps.signal.throwIfAborted();
      const reason = error instanceof FeedError ? error.message : 'unavailable';
      if (error instanceof FeedError && error.pauseUntil) state.jsonPauseUntil = error.pauseUntil;
      const status = error instanceof FeedError ? error.status : undefined;
      const pauseUntil = error instanceof FeedError ? error.pauseUntil : undefined;
      if (resumeOnly) {
        const gap = cursor.recovery!;
        gap.failures = Math.min(6, gap.failures + 1);
        gap.retryAfter = Math.max(
          start + Math.min(40 * 2 ** (gap.failures - 1), 360) * minute,
          pauseUntil ?? 0
        );
        // An invalid continuation needs a new head. Don't replay it on every tick.
        if (reason === 'cursor_loop' || status === 400 || status === 422) gap.next = '';
        deps.log('recovery_error', {
          authorId,
          minutes,
          reason,
          status,
          pauseUntil,
          retryAfter: gap.retryAfter,
        });
      } else {
        cursor.failures = Math.min((cursor.failures ?? 0) + 1, 6);
        const retryMinutes = Math.min(minutes, 40) * 2 ** (cursor.failures - 1);
        cursor.retryAfter = now + Math.min(retryMinutes, Math.max(minutes, 240)) * minute;
        deps.log('source_error', {
          authorId,
          minutes,
          reason,
          status,
          pauseUntil,
          retryAfter: cursor.retryAfter,
        });
      }
      save();
      continue;
    }
    deps.signal.throwIfAborted();
    const receivedAt = deps.now();
    const freshAgesMs: number[] = [];
    // Commit source progress and work together. An agent checkpoint may save
    // the shared volume at any await, so there must be no unqueued seen IDs.
    const groups = new Map<string, string[]>();
    for (const club of clubs) {
      const guidance = club.guidance ?? '';
      const targets = groups.get(guidance) ?? [];
      targets.push(club.clubSlug);
      groups.set(guidance, targets);
    }
    for (const post of page.posts) {
      const key = post.source.postId;
      if (state.seen[key]) continue;
      freshAgesMs.push(receivedAt - Date.parse(post.source.postedAt));
      state.seen[key] = start + MAX_SOURCE_AGE_MS;
      if (!isCandidate(post)) {
        filtered++;
        continue;
      }
      for (const [guidance, targets] of groups) {
        state.inbox.push({ ...post, guidance: guidance || undefined, clubs: targets });
        inputs++;
      }
    }
    if (page.recovery) {
      const gap = page.recovery;
      if (gap.depth >= 12) {
        // An endless chain of distinct cursors still has a hard budget.
        gap.depth = 0;
        gap.retryAfter = start + 360 * minute;
        deps.log('recovery_deferred', {
          authorId,
          minutes,
          reason: 'page_limit',
          retryAfter: gap.retryAfter,
        });
      } else if (!gap.retryAfter) gap.retryAfter = start;
      cursor.recovery = gap;
    } else {
      delete cursor.recovery;
      cursor.pending = until;
      cursor.anchors = page.anchors;
    }
    delete cursor.failures;
    delete cursor.retryAfter;
    // Profiles with only old posts start on a daily reactivation check.
    // New authored activity moves them to the regular four-hour cadence.
    if (dormant && page.posts.length > 0) cursor.reactivated = true;
    if (resumeOnly) {
      if (cursor.reactivated) cursor.nextPoll = Math.min(cursor.nextPoll!, now + 240 * minute);
      save();
      deps.log('recovery_polled', { authorId, minutes, gap: !!page.recovery, freshAgesMs });
      continue;
    }
    cursor.nextPoll = now + (cursor.reactivated ? 240 : minutes) * minute;
    save();
    deps.log('source_polled', {
      authorId,
      minutes,
      tick: now,
      nextPoll: cursor.nextPoll,
      dueAt: scheduled,
      gap: !!page.recovery,
      freshAgesMs,
    });
  }
  save();
  deps.log('scan', {
    accounts: accounts.size,
    due: due.length,
    reads,
    inputs,
    filtered,
    queued: state.inbox.length,
  });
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
      } else if (state.priority) {
        recordLogged(state.priority, prediction, now);
      }
      state.outbox.splice(state.outbox.indexOf(entry), 1);
    }
    save();
  }
}

export async function processJobs(store: Store, deps: Dependencies) {
  const { state, save } = store;
  const cutoff = deps.now() - MAX_SOURCE_AGE_MS;
  const fresh = state.inbox.filter((p) => Date.parse(p.source.postedAt) > cutoff);
  if (fresh.length < state.inbox.length)
    deps.log('expired_inbox', { count: state.inbox.length - fresh.length });
  state.jobs.push(...batchPosts(fresh));
  state.inbox = [];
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
  for (const p of state.inbox) busy.add(p.source.authorId);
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
