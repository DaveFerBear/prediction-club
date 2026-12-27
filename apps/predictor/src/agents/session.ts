import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { MarketSnapshot } from '@prediction-club/shared/predictions';

export interface AgentContext {
  apiKey: string;
  search(query: string, postedAt: string): Promise<MarketSnapshot[]>;
  read(id: string, postedAt: string): Promise<MarketSnapshot | null>;
  saved: unknown;
  checkpoint(value: unknown): void;
  log(event: string, fields: Record<string, unknown>): void;
  signal: AbortSignal;
  fetch?: typeof fetch;
  pollMs?: number;
}

export class AgentError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly code: 'AGENT_ERROR' | 'SESSION_UNCONFIRMED' = 'AGENT_ERROR',
    readonly runId?: string
  ) {
    super(message);
  }
}

class HttpError extends AgentError {
  constructor(readonly status: number) {
    // Explicit credential and billing failures can be fixed while the post is still timely.
    super('Agents API HTTP ' + status, status >= 500 || [401, 402, 403, 409, 429].includes(status));
  }
}

const sessionId = z.string().regex(/^sess_[A-Za-z0-9_-]+$/);
const name = z.enum(['find_markets', 'read_rules']);
const action = z.object({
  type: z.literal('function_call'),
  turn_id: z.string(),
  call_id: z.string(),
  name,
  arguments: z.unknown(),
});
const call = z.object({ id: z.string(), name, output: z.string() });
const checkpoint = z.object({ runId: z.string(), id: sessionId.optional(), calls: z.array(call) });
const session = z.object({
  status: z.string(),
  agent: z.object({ model: z.string() }).optional(),
  metadata: z.object({ run_id: z.string() }).optional(),
  required_actions: z.array(action).nullish(),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).nullish(),
  spend_control: z.object({ consumed: z.number().nullish() }).nullish(),
});

type Agent = {
  model: string;
  instructions: string;
  input: unknown[];
  schema: object;
  tools: object[];
  execute?: (tool: z.infer<typeof name>, args: unknown, signal: AbortSignal) => Promise<unknown>;
};

function decode(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new AgentError('Invalid agent JSON');
  }
}

// Never forward bearer credentials to redirects or include remote bodies in exceptions.
async function request(ctx: AgentContext, path: string, body?: object) {
  let res: Response;
  try {
    res = await (ctx.fetch ?? fetch)('https://api.openai.com/v1/agents/sessions' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + ctx.apiKey,
        'OpenAI-Beta': 'agents=v1',
        'Content-Type': 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(65_000)]),
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new AgentError('Agents API unavailable', true);
  }
  if (!res.ok) throw new HttpError(res.status);
  if (path.endsWith('/events')) return;
  return res.json().catch(() => {
    throw new AgentError('Invalid Agents API response', true);
  }) as Promise<unknown>;
}

async function finalAnswer(ctx: AgentContext, path: string) {
  const { data: turns } = z
    .object({
      data: z.array(
        z.object({
          id: z.string().regex(/^turn_[A-Za-z0-9_-]+$/),
          status: z.string(),
          subagent_id: z.string().nullish(),
        })
      ),
    })
    .parse(await request(ctx, path + '/turns'));
  const turn = turns.find((t) => !t.subagent_id);
  if (turn?.status !== 'completed') throw new AgentError('Agent turn incomplete');
  const { data } = z
    .object({
      data: z.array(
        z.object({
          type: z.string(),
          role: z.string().optional(),
          phase: z.string().nullish(),
          content: z.unknown(),
        })
      ),
    })
    .parse(await request(ctx, path + '/turns/' + turn.id + '/items?order=desc&limit=100'));
  const message = data.find(
    (m) =>
      m.type === 'message' &&
      m.role === 'assistant' &&
      (m.phase == null || m.phase === 'final_answer')
  );
  const output = z
    .array(z.object({ type: z.string(), text: z.string().optional() }))
    .parse(message?.content)
    .find((c) => c.type === 'output_text');
  if (!output?.text) throw new AgentError('Missing agent answer');
  return decode(output.text);
}

async function run(ctx: AgentContext, agent: Agent) {
  const { model, instructions, tools, schema } = agent;
  const body = {
    agent: {
      model,
      instructions,
      tools,
      reasoning: { effort: 'medium' },
      text: { format: { type: 'json_schema', schema } },
    },
    environment: { type: 'none' },
    input: JSON.stringify(agent.input),
    spend_control: { limit: 75 },
  };
  const runId =
    'predictor-' + createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24);
  const state =
    ctx.saved == null ? checkpoint.parse({ runId, calls: [] }) : checkpoint.parse(ctx.saved);
  if (state.runId !== runId) throw new AgentError('Agent checkpoint does not match input');
  const persist = () => ctx.checkpoint({ ...state, calls: [...state.calls] });
  ctx.signal.throwIfAborted();
  if (!state.id) {
    const unconfirmed = new AgentError(
      'Unconfirmed agent session creation: ' + runId,
      false,
      'SESSION_UNCONFIRMED',
      runId
    );
    if (ctx.saved != null) throw unconfirmed;
    // A lost POST response may still have started a billable session. Persist intent first.
    persist();
    try {
      const created = await request(ctx, '', { ...body, metadata: { run_id: runId } });
      state.id = z.object({ id: sessionId }).parse(created).id;
    } catch (error) {
      if (
        error instanceof HttpError &&
        [400, 401, 402, 403, 404, 422, 429].includes(error.status)
      ) {
        ctx.checkpoint(null);
        throw error;
      }
      throw unconfirmed;
    }
    persist();
  }
  const path = '/' + state.id;
  const fields = { model, runId, sessionId: state.id };
  ctx.log('agent_session', fields);

  for (let poll = 0; poll < 240; poll++) {
    const current = session.parse(await request(ctx, path));
    if (
      (current.agent && current.agent.model !== model) ||
      (current.metadata && current.metadata.run_id !== runId)
    ) {
      throw new AgentError('Agent session does not match its checkpoint');
    }
    if (current.status === 'idle') {
      ctx.log('agent_usage', {
        ...fields,
        ...current.usage,
        cents: current.spend_control?.consumed,
        calls: state.calls.length,
      });
      return { answer: await finalAnswer(ctx, path), calls: state.calls };
    }
    if (current.status === 'requires_action') {
      if (!agent.execute || !current.required_actions?.length)
        throw new AgentError('Unexpected tool request');
      const events = [];
      for (const a of current.required_actions) {
        let result = state.calls.find((c) => c.id === a.call_id);
        if (!result) {
          if (state.calls.length >= 14) throw new AgentError('Agent tool limit');
          const args = typeof a.arguments === 'string' ? decode(a.arguments) : a.arguments;
          const output = await agent.execute(a.name, args, ctx.signal);
          result = { id: a.call_id, name: a.name, output: JSON.stringify(output) };
          state.calls.push(result);
          ctx.log('agent_tool', {
            ...fields,
            tool: a.name,
            count: Array.isArray(output) ? output.length : 0,
          });
        }
        events.push({
          type: 'agent.session.input.tool_result',
          turn_id: a.turn_id,
          call_id: a.call_id,
          success: true,
          output: result.output,
        });
      }
      // Replay these exact snapshots if the API asks again after an interrupted POST.
      persist();
      await request(ctx, path + '/events', { events });
    } else if (!['queued', 'in_progress', 'running', 'initializing'].includes(current.status)) {
      throw new AgentError('Agent session failed');
    }
    await sleep(ctx.pollMs ?? 3000, undefined, { signal: ctx.signal });
  }
  throw new AgentError('Agent session poll timeout', true);
}

export async function runSession(ctx: AgentContext, agent: Agent) {
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(750_000)]);
  try {
    return await run({ ...ctx, signal }, agent);
  } catch (error) {
    if (error instanceof z.ZodError) throw new AgentError('Invalid agent response');
    if (!(error instanceof AgentError)) throw new AgentError('Agent session interrupted', true);
    throw error;
  }
}
