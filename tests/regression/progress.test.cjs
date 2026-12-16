'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { worker, round } = require('./fixtures.cjs');

test('a third committed round gets inspected despite two older unresolved rounds', async (t) => {
  for (const [i, id] of ['A', 'B', 'C'].entries()) {
    await round(id, 'COMMITTED', { time: new Date(Date.now() - (3 - i) * 1000) });
  }
  const pages = [];
  for (let poll = 0; poll < 3; poll++) {
    const candidates = await worker.listRoundsToResolve(2);
    pages.push(candidates.map((r) => r.id));
  }
  t.diagnostic('Selected pages ' + JSON.stringify(pages));
  assert.ok(pages.flat().includes('C'), 'Round C never inspected');
});
