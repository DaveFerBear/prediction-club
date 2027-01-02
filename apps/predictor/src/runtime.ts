import { discover, validate, type AgentContext } from './agents';
import type { Config } from './config';
import { marketTools } from './markets';
import { type Dependencies } from './pipeline';
import { createSubmitter } from './submit';
import { createJsonReader } from './teapaw-json';
import { verifySource } from './verify-source';

export function runtime(
  settings: Config,
  signal: AbortSignal,
  log: AgentContext['log']
): Dependencies {
  const tools = marketTools(signal);
  const fetchPosts = createJsonReader(settings.teapawApiKey, signal, log);
  const submit = createSubmitter(settings.webOrigin, settings.serviceToken, signal);
  function context(saved: unknown, checkpoint: AgentContext['checkpoint']): AgentContext {
    return { ...tools, apiKey: settings.apiKey, saved, checkpoint, log, signal };
  }
  return {
    signal,
    log,
    now: Date.now,
    get clubs() {
      return settings.clubs;
    },
    get intervals() {
      return settings.intervals;
    },
    get pollOverrides() {
      return settings.pollOverrides;
    },
    fetchPosts,
    discover: (posts, job, checkpoint) => discover(posts, context(job.saved, checkpoint)),
    validate: (proposals, posts, job, checkpoint) =>
      validate(proposals, posts, context(job.saved, checkpoint)),
    submit: async (prediction) =>
      (await verifySource(prediction.source, signal)) ?? submit(prediction),
  };
}
