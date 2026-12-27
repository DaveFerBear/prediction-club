import { discover, validate, type AgentContext } from './agents';
import type { Config } from './config';
import { marketTools } from './markets';
import { type Dependencies } from './pipeline';
import { createSubmitter } from './submit';
import { fetchPosts } from './x';

export function runtime(
  settings: Config,
  signal: AbortSignal,
  log: AgentContext['log']
): Dependencies {
  const tools = marketTools(signal);
  function context(saved: unknown, checkpoint: AgentContext['checkpoint']): AgentContext {
    return { ...tools, apiKey: settings.apiKey, saved, checkpoint, log, signal };
  }
  return {
    signal,
    log,
    now: Date.now,
    clubs: settings.clubs,
    fetchPosts: (account, from, until) => fetchPosts(account, from, until, settings.xToken, signal),
    discover: (posts, job, checkpoint) => discover(posts, context(job.saved, checkpoint)),
    validate: (proposals, posts, job, checkpoint) =>
      validate(proposals, posts, context(job.saved, checkpoint)),
    submit: createSubmitter(settings.webOrigin, settings.serviceToken, signal),
  };
}
