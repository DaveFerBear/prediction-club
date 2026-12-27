// Exercise both applications together. Intercept only the service boundaries.
// A live API key, Next server, wallet and database are unnecessary.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { config } = require('../../apps/predictor/src/config.ts');
const { runtime } = require('../../apps/predictor/src/runtime.ts');
const { poll, POLL_MS } = require('../../apps/predictor/src/pipeline.ts');
const { emptyState } = require('../../apps/predictor/src/state.ts');
const { POST } = require('../../apps/web/src/app/api/internal/predictions/route.ts');

test('a new X post travels through both agents and the web route, ending at LOGGED', async (t) => {
  const env = {
    PREDICTOR_WEB_ORIGIN: 'https://web.example',
    PREDICTOR_CLUBS_JSON: JSON.stringify(
      require('../../apps/predictor/clubs.example.json').slice(0, 1)
    ),
    X_BEARER_TOKEN: 'test-timeline-token',
    PREDICTOR_SERVICE_TOKEN: 'test-log-only-token-'.repeat(2),
    OPENAI_API_KEY: 'test-research-token',
    NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED: 'true',
  };
  const settings = config(env);
  const web = {
    PREDICTOR_CLUBS_JSON: env.PREDICTOR_CLUBS_JSON,
    PREDICTOR_SERVICE_TOKEN_SHA256: createHash('sha256')
      .update(env.PREDICTOR_SERVICE_TOKEN)
      .digest('hex'),
    NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED: env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED,
  };
  for (const [name, value] of Object.entries(web)) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  const now = Date.now();
  const iso = (offset) => new Date(now + offset).toISOString();
  const post = {
    id: '123',
    text: 'The device ships tomorrow.',
    author_id: settings.clubs[0].accounts[0].authorId,
    created_at: iso(-60_000),
  };
  const market = {
    id: '234',
    version: 'v1',
    conditionId: '0x' + 'a'.repeat(64),
    active: true,
    closed: false,
    acceptingOrders: true,
    acceptingOrdersTimestamp: iso(-3600000),
    endDate: iso(86400000),
    question: 'Will it ship tomorrow?',
    description: 'Resolves at first shipment.',
    outcomes: '["Yes","No"]',
    clobTokenIds: '["456","789"]',
  };
  const decision = {
    post: 1,
    reason: '',
    matches: [
      {
        market_id: market.id,
        outcome: 'Yes',
        kind: 'direct',
        forecast: post.text,
        basis: 'Same deadline',
      },
    ],
  };
  const review = {
    case: 1,
    decision: 'direct',
    reason_code: 'aligned',
    explanation: 'The post gives this precise shipping window.',
  };
  const logs = [];
  const requests = [];
  const models = [];
  const actions = [];
  let webCalls = 0;
  let gammaReads = 0;
  t.mock.method(console, 'info', (line) => logs.push(JSON.parse(line)));
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    const auth = new Headers(options.headers).get('authorization');
    const body = options.body ? JSON.parse(options.body) : undefined;
    requests.push([url.hostname, auth]);
    if (url.hostname === 'api.x.com')
      return Response.json({ meta: { result_count: 1 }, data: [post] });
    if (url.hostname === 'gamma-api.polymarket.com') {
      if (url.pathname === '/public-search')
        return Response.json({ events: [{ id: '42', markets: [market] }] });
      gammaReads++;
      return Response.json(market);
    }
    if (url.hostname === 'web.example') {
      webCalls++;
      assert.equal(url.pathname, '/api/internal/predictions');
      return POST(new Request(input, options));
    }
    assert.equal(url.hostname, 'api.openai.com');
    if (body?.agent) {
      models.push(body.agent.model);
      return Response.json({ id: models.length === 1 ? 'sess_sol' : 'sess_astra' });
    }
    const sol = url.pathname.includes('sess_sol');
    if (body?.events) {
      actions.push(JSON.parse(body.events[0].output));
      return Response.json({});
    }
    if (url.pathname.endsWith('/items')) {
      const answer = sol ? { decisions: [decision] } : { reviews: [review] };
      return Response.json({
        data: [
          {
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'output_text', text: JSON.stringify(answer) }],
          },
        ],
      });
    }
    if (url.pathname.endsWith('/turns'))
      return Response.json({ data: [{ id: 'turn_1', status: 'completed' }] });
    if (sol && actions.length < 2) {
      const read = actions.length === 1;
      return Response.json({
        status: 'requires_action',
        required_actions: [
          {
            type: 'function_call',
            turn_id: 'turn_1',
            call_id: 'call_' + actions.length,
            name: read ? 'read_rules' : 'find_markets',
            arguments: read
              ? { contracts: [{ post: 1, market_id: market.id }] }
              : { searches: [{ post: 1, query: 'device' }] },
          },
        ],
      });
    }
    return Response.json({ status: 'idle' });
  });

  const store = { state: emptyState(), save() {} };
  const deps = runtime(settings, new AbortController().signal, (event, fields) =>
    logs.push({ event, ...fields })
  );
  await poll(store, { ...deps, now: () => now - POLL_MS });
  assert.equal(requests.length, 0);
  await poll(store, { ...deps, now: () => now });
  assert.deepEqual(models, ['gpt-6.2-sol', 'gpt-6.3-astra']);
  assert.equal(actions[1][0].market.rules, market.description);
  assert.equal(gammaReads, 2);
  assert.equal(webCalls, 1);
  assert.equal(store.state.outbox.length, 0);
  const logged = logs.filter((l) => l.event === 'predictor.prediction');
  assert.equal(logged.length, 1);
  assert.equal(logged[0].status, 'LOGGED');
  assert.equal(logged[0].predictionId, 'predictor:elon-predicts:123:234');
  assert.equal(logged[0].rationale, review.explanation);
  assert.ok(logs.some((l) => l.event === 'submission' && l.kind === 'logged'));
  const credentials = {
    'api.x.com': 'Bearer ' + env.X_BEARER_TOKEN,
    'api.openai.com': 'Bearer ' + env.OPENAI_API_KEY,
    'web.example': 'Bearer ' + env.PREDICTOR_SERVICE_TOKEN,
    'gamma-api.polymarket.com': null,
  };
  for (const [host, header] of requests) assert.equal(header, credentials[host]);
  for (const key of [env.X_BEARER_TOKEN, env.OPENAI_API_KEY, env.PREDICTOR_SERVICE_TOKEN]) {
    assert.ok(!JSON.stringify([logs, store.state]).includes(key));
  }
});
