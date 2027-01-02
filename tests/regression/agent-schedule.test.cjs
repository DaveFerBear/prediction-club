'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { toHex } = require('viem');
const { scheduledSlugs, scheduledBudget } = require('@/lib/agent-orders');
const { scheduledWallets } = require('@/scripts/agents/agent-schedule');
const { scheduledRun } = require('@/scripts/agents/scheduled-agents');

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

// Render only the installer's schedule and unit templates, never its privileged host operations.
function renderSchedule(hour, minute) {
  const source = readFileSync('apps/web/src/scripts/agents/install-agent-timer.sh', 'utf8');
  const schedule = source.match(/^hour=\$\(\([\s\S]*?(?=^exec 9>)/m)[0];
  const units = [...source.matchAll(/<<UNIT\n([\s\S]*?)\nUNIT/g)].map((m) => m[1]);
  assert.equal(units.length, 2);
  const template = [
    schedule,
    'worker_check=fixture',
    'image=fixture',
    'cat <<UNIT',
    ...units,
    'UNIT',
  ].join('\n');
  const result = spawnSync('bash', ['-euc', template, '--', 'fixture', hour, minute], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.replace(/\\\n\s*/g, ' ');
}

test('UTC timer dispatches one pinned club per slot and never catches up outside that minute', () => {
  const units = renderSchedule('01', '44');
  assert.match(units, /^OnCalendar=\*-\*-\* 01,05,09,13,17,21:44:00 UTC$/m);
  assert.match(units, /^Persistent=false$/m);
  assert.match(units, /^ExecStartPre=.*prediction-chainworker/m);
  const command = units.match(/^ExecStart=:(.*)$/m)[1];
  assert.match(command, /\/usr\/bin\/date -u \+%%H:%%M/);
  assert.match(command, /exec \/usr\/bin\/docker /);
  // Substitute the clock and capture the final argv before it could reach Docker.
  const preview = command
    .replace('/usr/bin/date -u +%%H:%%M', 'echo "$SLOT"')
    .replace('exec /usr/bin/docker ', 'echo docker ');
  const inventory = scheduledSlugs.map((slug) => ({ slug }));
  const times = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0') + ':44');
  for (const time of [...times, '01:43', '05:45', '23:59', '00:00']) {
    const result = spawnSync('bash', ['-euc', preview], {
      env: { PATH: process.env.PATH, SLOT: time },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const [hour, minute] = time.split(':').map(Number);
    if (minute !== 44 || hour % 4 !== 1) {
      assert.match(result.stdout, /^\[club-agents\] No slot/);
      assert.doesNotMatch(result.stdout, /docker|--commit/);
      continue;
    }
    const args = result.stdout.trim().split(/\s+/);
    assert.equal(args[0], 'docker');
    const flags = args.slice(args.indexOf('src/scripts/agents/scheduled-agents.ts') + 1);
    const club = inventory[(hour - 1) / 4];
    assert.deepEqual(flags, ['--commit', '--club=' + club.slug]);
    assert.deepEqual(
      scheduledRun(flags, () => inventory),
      { mode: '--commit', wallets: [club] }
    );
  }
});
