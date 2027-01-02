'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { toHex } = require('viem');
const { scheduledSlugs, scheduledBudget } = require('@/lib/agent-orders');
const { scheduledWallets } = require('@/scripts/agents/agent-schedule');

test('the scheduled inventory pins exactly the six approved club Safes', () => {
  const slugs = [
    'openai-predicts',
    'hft-gods',
    'daily-sports',
    'macro-pulse',
    'crypto-vol-swing',
    'us-politics-daily',
  ];
  assert.deepEqual(scheduledSlugs, slugs);
  assert.equal(scheduledBudget, '1100000');
  const map = Object.fromEntries(slugs.map((s, i) => [s, toHex(i + 1, { size: 20 })]));
  const read = (m) => scheduledWallets(JSON.stringify(m));
  const wallets = read({
    ...map,
    'team-canada': toHex(17, { size: 20 }),
    tap: toHex(22, { size: 20 }),
  });
  assert.deepEqual(
    wallets.map((w) => w.slug),
    slugs
  );
  assert.ok(wallets.every((w) => w.kind === 'club'));
  for (const override of [null, undefined, '0x1234', toHex(0, { size: 20 }), map['daily-sports']])
    assert.throws(() => read({ ...map, 'hft-gods': override }));
});

test('the scheduler cannot override amount, model, recipient, or combine check and commit', () => {
  for (const flags of [
    ['--commit', '--check'],
    ['--amount-usdc=2'],
    ['--commit=false'],
    ['--model=test'],
    ['--agent=team-canada'],
  ]) {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'apps/web/src/scripts/agents/scheduled-agents.ts', ...flags],
      {
        env: {
          PATH: process.env.PATH,
          TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
          DATABASE_URL: 'invalid',
          AGENT_WRAP_SAFES_JSON: '{}',
          POLYGON_RPC_URL: 'invalid',
        },
        encoding: 'utf8',
        timeout: 12000,
      }
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /Stopped before running/);
    assert.doesNotMatch(result.stdout, /QUEUED/);
  }
});
