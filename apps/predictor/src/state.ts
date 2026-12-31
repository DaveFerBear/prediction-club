import type { Recovery } from './teapaw';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PredictionSubmission } from '@prediction-club/shared/predictions';
import type { AgentInput, Proposal } from './agents';

export type Post = AgentInput & { clubs: string[] };
type Attempt = { failures?: number; retryAfter?: number };
export type Job = Attempt & { posts: Post[]; saved?: unknown } & (
    | { stage: 'discover' }
    | { stage: 'validate'; proposals: Proposal[] }
  );
export type Delivery = Attempt & { prediction: PredictionSubmission; ends: number };

export type PriorityHistory = {
  matches: { authorId: string; marketId: string; postedAt: number }[];
  startedAt?: number;
  lastSync?: number;
};

export type State = {
  version: 1;
  priority?: PriorityHistory;
  // Keep the completed cursor separate from an in-flight, fully paginated window.
  accounts: Record<
    string,
    {
      activated: number;
      through: number;
      pending?: number;
      nextPoll?: number;
      pollMinutes?: number;
      retryAfter?: number;
      failures?: number;
      recovery?: Recovery;
      reactivated?: true;
      anchors?: string[];
    }
  >;
  inbox: Post[];
  // Preserve the anonymous RSS reader's legacy deadline across a rollback.
  feedPauseUntil?: number;
  jsonPauseUntil?: number;
  seen: Record<string, number>;
  calls: Record<string, { predictionId: string; outcome: string; marketId: string; ends: number }>;
  jobs: Job[];
  outbox: Delivery[];
};
export function emptyState(): State {
  return { version: 1, accounts: {}, inbox: [], seen: {}, calls: {}, jobs: [], outbox: [] };
}

// Only the single poller owns this volume. Persist synchronously before each
// irreversible step, so concurrent sessions always save the latest snapshot.
export function openStore(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'checkpoint.json');
  const state: State = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : emptyState();
  state.inbox ??= []; // Upgrade existing v1 checkpoints in place.
  if (
    !Array.isArray(state.inbox) ||
    state.version !== 1 ||
    !state.accounts ||
    (state.priority !== undefined && !Array.isArray(state.priority.matches)) ||
    !state.seen ||
    !state.calls ||
    !Array.isArray(state.jobs) ||
    !Array.isArray(state.outbox)
  )
    throw new Error('Invalid checkpoint');
  function save() {
    writeFileSync(path + '.tmp', JSON.stringify(state), { mode: 0o600, flush: true });
    renameSync(path + '.tmp', path);
  }
  function heartbeat() {
    writeFileSync(join(directory, 'heartbeat'), new Date().toISOString(), { mode: 0o600 });
  }
  return { state, save, heartbeat };
}
export type Store = Pick<ReturnType<typeof openStore>, 'state' | 'save'>;
