import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MarketSnapshot } from '@prediction-club/shared/predictions';
import { AgentError, discover, validate, type AgentContext, type AgentInput } from './index';

const post: AgentInput = {
  source: { postId: '1', authorId: '2', handle: 'example', postedAt: '2026-09-01T12:00:00Z' },
  text: 'Device will ship by October.',
  quote: 'Launch news',
};
const market: MarketSnapshot = {
  id: '123',
  conditionId: '0x' + 'a'.repeat(64),
  outcomes: ['Yes', 'No'],
  question: 'Device shipped before October 1?',
  rules: 'Confirmed shipments only.',
  listed: '2026-08-01T00:00:00Z',
  end: '2026-10-01T00:00:00Z',
};
const pick = {
  market_id: market.id,
  outcome: 'Yes',
  kind: 'direct',
  forecast: post.text,
  basis: 'Specific date.',
};

function action(name: string, args: object) {
  return {
    status: 'requires_action',
    required_actions: [
      {
        type: 'function_call',
        call_id: 'exec_' + name,
        turn_id: 'turn_abc',
        name,
        arguments: args,
      },
    ],
  };
}
const find = action('find_markets', { searches: [{ post: 1, query: 'Device' }] });
const read = action('read_rules', { contracts: [{ post: 1, market_id: market.id }] });

function completed(answer: unknown) {
  return [
    {
      status: 'idle',
      usage: { input_tokens: 100, output_tokens: 22 },
      spend_control: { consumed: 2 },
    },
    { data: [{ id: 'turn_abc', status: 'completed' }] },
    {
      data: [
        {
          type: 'message',
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: JSON.stringify(answer) }],
        },
      ],
    },
  ];
}

// Follow the sequence from the recorded Agents API sessions. Never use a live key.
function harness(...responses: unknown[]) {
  const requests: { url: string; body?: string; options?: RequestInit }[] = [];
  const logs: unknown[] = [];
  const ctx: AgentContext = {
    apiKey: 'test-secret',
    signal: new AbortController().signal,
    saved: null,
    checkpoint(value) {
      ctx.saved = structuredClone(value);
    },
    log(event, fields) {
      logs.push({ event, ...fields });
    },
    search: async () => [{ ...market, eventId: '777' }],
    read: async () => market,
    pollMs: 0,
    fetch: async (url, options) => {
      requests.push({ url: String(url), body: options?.body as string, options });
      const next = responses.shift();
      if (next === undefined) throw Error('Unexpected request');
      return next instanceof Response ? next : Response.json(next);
    },
  };
  return { ctx, requests, logs };
}

test('Sol resumes after an interrupted tool POST and Astra sees the exact verified contract', async () => {
  const { ctx, requests, logs } = harness(
    { id: 'sess_test' },
    find,
    {},
    read,
    new Response('secret', { status: 503 }),
    read,
    {},
    ...completed({ decisions: [{ post: 1, matches: [pick], reason: '' }] })
  );
  await assert.rejects(
    discover([post], ctx),
    (e: AgentError) => e.retryable && !e.message.includes('secret')
  );
  ctx.read = async () => {
    throw Error('Cannot refetch mutable rules on replay');
  };
  const proposals = await discover([post], ctx);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].postId, post.source.postId);
  assert.deepEqual(proposals[0].market, { ...market, eventId: '777' });
  const first = requests[0];
  assert.equal(first.url, 'https://api.openai.com/v1/agents/sessions');
  assert.equal(first.options?.redirect, 'error');
  assert.equal(new Headers(first.options?.headers).get('OpenAI-Beta'), 'agents=v1');
  const body = JSON.parse(first.body!);
  assert.equal(body.agent.model, 'gpt-6.2-sol');
  assert.equal(body.spend_control.limit, 75);
  assert.equal(body.environment.type, 'none');
  assert.equal(requests[4].body, requests[6].body);
  assert.ok(requests[6].url.endsWith('/sess_test/events'));
  assert.equal(JSON.parse(requests[6].body!).events[0].type, 'agent.session.input.tool_result');
  assert.match(JSON.stringify(logs), /"cents":2/);
  assert.ok(!JSON.stringify(logs).includes(ctx.apiKey));
  const review = harness(
    { id: 'sess_review' },
    ...completed({
      reviews: [
        {
          case: 1,
          decision: 'inferred',
          reason_code: 'grounded_proxy',
          explanation: 'Reasonable timing.',
        },
      ],
    })
  );
  assert.deepEqual(await validate(proposals, [post], review.ctx), [
    { decision: 'inferred', reason: 'grounded_proxy', explanation: 'Reasonable timing.' },
  ]);
  const validation = JSON.parse(review.requests[0].body!);
  assert.equal(validation.agent.model, 'gpt-6.3-astra');
  assert.deepEqual(validation.agent.tools, []);
  assert.deepEqual(JSON.parse(validation.input)[0].contract, proposals[0].market);
});

test('rejects fabricated IDs, wrong outcomes and proposals with no rule read', async () => {
  const { ctx, logs } = harness(
    { id: 'sess_test' },
    find,
    {},
    read,
    {},
    ...completed({
      decisions: [
        {
          post: 1,
          matches: [
            { ...pick, market_id: '456' },
            { ...pick, outcome: 'Maybe' },
          ],
          reason: '',
        },
      ],
    })
  );
  assert.deepEqual(await discover([post], ctx), []);
  assert.equal(logs.filter((x) => (x as { event: string }).event === 'invalid_proposal').length, 2);
  const first = harness(
    { id: 'sess_test' },
    find,
    {},
    ...completed({ decisions: [{ post: 1, matches: [pick], reason: '' }] })
  );
  assert.deepEqual(await discover([post], first.ctx), []);
});

test('unknown tools or missing post decisions stop the batch', async () => {
  const bad = harness({ id: 'sess_test' }, action('submit_round', {}));
  await assert.rejects(discover([post], bad.ctx), AgentError);
  assert.equal(bad.requests.length, 2);
  const missing = harness({ id: 'sess_test' }, ...completed({ decisions: [] }));
  await assert.rejects(discover([post], missing.ctx), /Missing or duplicate post/);
});

test('unknown session creation outcome never creates a second billable session', async () => {
  const { ctx, requests } = harness(new Response('test-secret', { status: 502 }));
  const unconfirmed = (e: AgentError) =>
    e.code === 'SESSION_UNCONFIRMED' && !!e.runId && !e.retryable;
  await assert.rejects(discover([post], ctx), unconfirmed);
  await assert.rejects(discover([post], ctx), unconfirmed);
  await assert.rejects(discover([{ ...post, text: 'changed' }], ctx), /checkpoint/);
  assert.equal(requests.length, 1);
});

test('explicit account and rate limit errors allow retry, empty input makes no calls', async () => {
  for (const status of [401, 402, 403, 429]) {
    const { ctx, requests } = harness(new Response('test-secret', { status }));
    assert.deepEqual(await discover([], ctx), []);
    assert.deepEqual(await validate([], [], ctx), []);
    await assert.rejects(
      discover([post], ctx),
      (e: AgentError) => e.retryable && !e.message.includes('test-secret')
    );
    assert.equal(ctx.saved, null);
    assert.equal(requests.length, 1);
  }
});

test('a checkpoint cannot resume another model or run', async () => {
  for (const wrong of [{ agent: { model: 'other' } }, { metadata: { run_id: 'other' } }]) {
    const { ctx, requests } = harness({ id: 'sess_test' }, { status: 'idle', ...wrong });
    await assert.rejects(discover([post], ctx), /does not match/);
    assert.equal(requests.length, 2);
  }
});

test('Astra verdicts correlate by case number and invalid grades fail closed', async () => {
  const posts = [post, { ...post, source: { ...post.source, postId: '2' } }];
  const proposals = posts.map(({ source }) => ({
    ...pick,
    kind: 'direct' as const,
    market,
    postId: source.postId,
  }));
  const rejected = {
    case: 1,
    decision: 'reject',
    reason_code: 'timing',
    explanation: 'Date unclear.',
  };
  const direct = {
    case: 2,
    decision: 'direct',
    reason_code: 'aligned',
    explanation: 'Exact timeline.',
  };
  const verdict = (reviews: unknown[]) =>
    validate(proposals, posts, harness({ id: 'sess_review' }, ...completed({ reviews })).ctx);
  assert.deepEqual(
    (await verdict([direct, rejected])).map((r) => r.decision),
    ['reject', 'direct']
  );
  await assert.rejects(verdict([direct, direct]), /duplicate validation/);
  await assert.rejects(verdict([rejected, { ...direct, reason_code: 'timing' }]), /Inconsistent/);
  await assert.rejects(verdict([direct]), /Missing/);
  await assert.rejects(validate([proposals[0], proposals[0]], posts, harness().ctx), /batch/);
});
