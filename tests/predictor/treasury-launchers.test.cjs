'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const src = (name) =>
  readFileSync(join(__dirname, '../../apps/web/src/scripts/agents/treasury', name), 'utf8');
const image = 'sha256:' + 'e'.repeat(64);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'treasury-launchers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, content) => writeFileSync(join(dir, name), content, { mode: 0o700 });
  for (const file of ['container.sh', 'run-funding.sh', 'run-trading.sh']) {
    write(
      file,
      src(file)
        .replaceAll('/etc/prediction-treasury', dir)
        .replaceAll('/usr/bin/docker', dir + '/docker')
    );
  }
  write(
    'id',
    '#!/bin/sh\ntest "$2" = prediction-treasury || exit 2\nif test "$1" = -u; then echo 111; else echo 222; fi\n'
  );
  write(
    'docker',
    `#!/bin/sh
printf '%s\\n' "$@"
if read -r input; then
  test "$input" = "fixture only" || exit 2
  echo stdin-received
fi
`
  );
  write('runner.env', 'NODE_ENV=production\n');
  const run = (job, args = [], extra = {}) =>
    spawnSync('/bin/sh', [join(dir, 'run-' + job + '.sh'), ...args], {
      input: '',
      encoding: 'utf8',
      env: { PATH: dir + ':/usr/bin:/bin', PILOT_IMAGE: image, ...extra },
    });
  function command(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    const words = result.stdout.trim().split('\n');
    for (const flag of [
      'run',
      '--rm',
      '--pull=never',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--memory=384m',
      '/tmp:rw,nosuid,nodev,size=32m',
      '111:222',
      dir + '/runner.env',
      'type=bind,src=' + dir + '/policy,dst=/policy,readonly',
      image,
    ])
      assert.ok(words.includes(flag), flag);
    assert.doesNotMatch(result.stdout, /fixture only|AGENT_TAP_PRIVATE_KEY/);
    return words;
  }
  function refused(...args) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '', 'Docker must never start after a failed guard');
  }
  return { command, refused, write, dir };
}

test('treasury units default to separate keyless previews and reject ambiguous launches', (t) => {
  const { command, refused, write } = fixture(t);
  for (const [job, unit] of [
    ['funding', 'prediction-treasury'],
    ['trading', 'prediction-pilot-trading'],
  ]) {
    const service = src(unit + '.service');
    assert.ok(service.includes('ExecStart=/etc/prediction-treasury/run-' + job + '.sh\n'));
    assert.doesNotMatch(service, /LoadCredential|--execute/);
    const args = command(job);
    assert.equal(args.at(-1), '--dry-run');
    assert.deepEqual(args, command(job, ['--dry-run']));
    assert.doesNotMatch(args.join(' '), /credential|stdin-received|--execute/);
    for (const id of [
      '',
      'latest',
      image.slice(0, -1),
      image + 'a',
      image.slice(7),
      'sha256:' + 'g'.repeat(64),
    ])
      refused(job, [], { PILOT_IMAGE: id });
    refused(job, ['--dry-run', '--execute']);
    refused(job, ['--unexpected']);
    refused(job, [], { AGENT_TAP_PRIVATE_KEY: 'fixture' });
  }
  write('runner.env', ' AGENT_TAP_PRIVATE_KEY=fixture\n');
  refused('funding');
  refused('trading');
});

test('only explicitly enabled funding receives the systemd credential over stdin', (t) => {
  const { command, refused, write, dir } = fixture(t);
  assert.match(
    src('prediction-treasury.service'),
    /^ExecStartPre=.*run-funding\.sh --queue-health$/m
  );
  const env = { CREDENTIALS_DIRECTORY: dir };
  refused('funding', ['--execute']);
  refused('funding', ['--execute'], env);
  write('tap', 'fixture only\n');
  const health = command('funding', ['--queue-health'], env);
  assert.equal(health.at(-1), 'queue-health.cjs');
  assert.doesNotMatch(health.join(' '), /credential|stdin-received/);
  assert.deepEqual(command('funding', [], env).slice(-2), ['--auto', '--dry-run']);
  const live = command('funding', ['--execute'], env);
  assert.ok(live.includes('-i'));
  assert.ok(
    live.includes(
      'type=bind,src=' + dir + '/credential.cjs,dst=/app/apps/web/credential.cjs,readonly'
    )
  );
  assert.deepEqual(live.slice(-6), [
    image,
    '--import',
    'tsx',
    'credential.cjs',
    'fund',
    'stdin-received',
  ]);
});

test('trading loads only policy files and the five reviewed overlay sources when selected', (t) => {
  const { command, refused } = fixture(t);
  const rebuilt = command('trading', ['--execute']);
  assert.doesNotMatch(rebuilt.join(' '), /credential|stdin-received|\/opt\/prediction/);
  assert.deepEqual(rebuilt.slice(-5), [
    image,
    '--import',
    'tsx',
    'src/scripts/agents/trade-predictor.ts',
    '--execute',
  ]);
  assert.ok(rebuilt.includes('PREDICTOR_TRADING_POLICY_FILE=/trading/policy.json'));
  const mounted = command('trading', ['--execute'], { PILOT_SOURCE: 'overlay' });
  const overlays = mounted.filter((w) => w.includes('/opt/prediction-pilot-16-v1/'));
  assert.deepEqual(
    overlays,
    [
      'apps/chainworker/src/controllers/predictor-policy.ts',
      ...['predictor-trading', 'trade-predictor', 'agent-funding', 'funding-eligibility'].map(
        (name) => 'apps/web/src/scripts/agents/' + name + '.ts'
      ),
    ].map(
      (path) =>
        'type=bind,src=/opt/prediction-pilot-16-v1/' + path + ',dst=/app/' + path + ',readonly'
    )
  );
  assert.deepEqual(
    mounted.filter((w) => !overlays.includes(w) && w !== '--mount'),
    rebuilt.filter((w) => w !== '--mount')
  );
  refused('trading', ['--execute'], { PILOT_SOURCE: 'other' });
});

test('queue health exposes only aggregate counts and always disconnects', async () => {
  for (const denied of [false, true]) {
    const lines = [];
    const process = { exitCode: 0 };
    let disconnected = false;
    const prisma = {
      predictionFundingRequest: {
        count: async ({ where }) => {
          assert.equal(where.processedAt, null);
          assert.ok(where.expiresAt.gt.getTime() > 0);
          return where.clubId ? 2 : 4;
        },
      },
      treasuryTransfer: { count: async () => 5 },
      $disconnect() {
        disconnected = true;
      },
    };
    await runInNewContext(src('queue-health.cjs'), {
      process,
      console: { log: (line) => lines.push(line), error: (line) => lines.push(line) },
      require(name) {
        if (name === '@prediction-club/db') return { prisma };
        assert.equal(name, './src/scripts/agents/funding-policy.ts');
        return {
          approvedClubIds(scope) {
            assert.equal(scope, 'auto');
            if (denied) throw new Error('private-policy-details');
            return ['private-club-id'];
          },
        };
      },
    });
    assert.equal(disconnected, true);
    assert.equal(process.exitCode, denied ? 1 : 0);
    assert.deepEqual(lines, [
      denied
        ? '[treasury] queue check failed'
        : '[treasury] active=4 approvedClubs=1 eligibleByClub=2 transfers=5',
    ]);
  }
});

test('funding on the original image mounts only the reviewed per-club cutoff module', (t) => {
  const { command, refused, write, dir } = fixture(t);
  write('tap', 'fixture only\n');
  const env = { PILOT_SOURCE: 'overlay', CREDENTIALS_DIRECTORY: dir };
  const path = 'apps/web/src/scripts/agents/agent-funding.ts';
  for (const mode of ['--execute', '--dry-run']) {
    const args = command('funding', [mode], env);
    assert.deepEqual(
      args.filter((s) => s.includes('/opt/prediction')),
      ['type=bind,src=/opt/prediction-pilot-16-v1/' + path + ',dst=/app/' + path + ',readonly']
    );
  }
  refused('funding', ['--execute'], { ...env, PILOT_SOURCE: 'other' });
});

test('funding reads the first-match pins only on explicit opt-in and never mounts them writable', (t) => {
  const { command, refused, write, dir } = fixture(t);
  write('tap', 'fixture only\n');
  for (const mode of ['--queue-health', '--dry-run', '--execute']) {
    const env = { CREDENTIALS_DIRECTORY: dir };
    assert.doesNotMatch(
      command('funding', [mode], env).join(' '),
      /\/trading|PREDICTOR_TRADING_POLICY_FILE/
    );
    refused('funding', [mode], { ...env, PILOT_FIRST_MATCH: 'invalid' });
    refused('funding', [mode], { ...env, PILOT_FIRST_MATCH: 'true', PILOT_SOURCE: 'overlay' });
    const args = command('funding', [mode], { ...env, PILOT_FIRST_MATCH: 'true' });
    assert.deepEqual(
      args.filter((s) => s.includes('dst=/trading')),
      ['type=bind,src=' + dir + '/trading,dst=/trading,readonly']
    );
    assert.ok(args.includes('PREDICTOR_TRADING_POLICY_FILE=/trading/policy.json'));
    assert.equal(args.includes('stdin-received'), mode === '--execute');
  }
});

test('credential check requires exactly 22 base destinations and verifies all additional senders and scopes', () => {
  function check(count, extra = 0, manual = false, mismatched = false) {
    const process = { argv: ['node', 'credential.cjs', 'check'], env: {}, exitCode: 0 };
    const stub = {
      'node:fs': { readFileSync: () => '0x' + '1'.repeat(64) },
      'viem/accounts': { privateKeyToAccount: () => ({ address: 'sender' }) },
      viem: { isAddressEqual: (a, b) => a === b },
      './src/scripts/agents/funding-policy.ts': {
        fundingDestinations: () => ({
          baseCount: count,
          approvals: Array.from({ length: count + extra }, (_, i) => ({
            scope: manual && i === count + extra - 1 ? 'manual' : 'auto',
            sender: mismatched && i === count + extra - 1 ? 'wrong' : 'sender',
          })),
        }),
      },
    };
    runInNewContext(src('credential.cjs'), {
      process,
      require: (name) => stub[name],
      console: { log() {}, error() {} },
    });
    assert.deepEqual(process.env, {});
    return process.exitCode;
  }
  assert.equal(check(22), 0);
  for (const count of [0, 16, 21, 23]) assert.equal(check(count), 1);
  assert.equal(check(21, 1), 1);
  assert.equal(check(22, 964), 0);
  assert.equal(check(22, 965), 1);
  for (const extra of [0, 1]) {
    assert.equal(check(22, extra, true), 1);
    assert.equal(check(22, extra, false, true), 1);
  }
});
