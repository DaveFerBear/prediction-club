import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marketTools } from './markets';

const market = {
  id: '21',
  version: 'v1',
  conditionId: '0x' + '1'.repeat(64),
  active: true,
  closed: false,
  acceptingOrders: true,
  acceptingOrdersTimestamp: '2026-02-02T00:00:00Z',
  endDate: '2099-12-31T12:00:00Z',
  description: 'Resolve using final results',
  question: 'Will it win?',
  outcomes: ['A', 'B'],
  clobTokenIds: '["333","444"]',
};

test('Gamma reads are fixed-origin, cached per poll and filtered as of each post', async (t) => {
  const requests = t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://gamma-api.polymarket.com');
    assert.equal(init.redirect, 'error');
    if (url.pathname === '/public-search') {
      assert.equal(url.searchParams.get('q'), 'A & B');
      return Response.json({
        events: [{ id: '2', markets: [market, market, { ...market, id: '22', version: 'v2' }] }],
      });
    }
    assert.equal(url.pathname, '/markets/21');
    return Response.json(market);
  });
  const tools = marketTools(new AbortController().signal);
  const before = '2026-02-01T00:00:00Z';
  const after = '2026-02-03T00:00:00Z';
  assert.deepEqual(await tools.search('A & B', before), []);
  const results = await tools.search('A & B', after);
  assert.deepEqual(
    results.map((m) => m.id),
    ['21']
  );
  assert.equal(results[0].eventId, '2');
  assert.equal(await tools.read('../21', after), null);
  assert.equal(await tools.read('21', before), null);
  assert.equal((await tools.read('21', after))?.rules, market.description);
  assert.equal(requests.mock.callCount(), 2);
});
