const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { generateLocal, parseEnvFile } = require('./generate-env');

const settings = `# Synthetic credentials only
GCP_PROJECT_ID="example-project"
GCP_VM_NAME=example-worker
GCP_ZONE=example-zone
DATABASE_URL="postgresql://example/?sslmode=require&x=y"
TURNKEY_API_PUBLIC_KEY=public
TURNKEY_API_PRIVATE_KEY=private
POLY_BUILDER_API_KEY=builder
POLY_BUILDER_SECRET=obsolete
export POLY_BUILDER_SECRET = 'literal$()#x==' # comment
POLY_BUILDER_PASSPHRASE="$(touch should-not-exist)"
POLYMARKET_RELAYER_URL=https://example.test/
`;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chainworker-test-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const input = path.join(dir, 'worker.env');
  const output = path.join(dir, 'docker.env');
  fs.writeFileSync(input, settings);
  const env = { PATH: dir + ':' + process.env.PATH, TMPDIR: dir, FIXTURE: dir };
  const mock = (name, script) =>
    fs.writeFileSync(path.join(dir, name), '#!/bin/bash\nset -eu\n' + script, { mode: 0o700 });
  const run = (bin, args, extra = {}) =>
    spawnSync(bin, args, { cwd: dir, encoding: 'utf8', env: { ...env, ...extra } });
  const render = (extra) =>
    run(
      process.execPath,
      [path.join(__dirname, 'generate-env.js'), '--docker', input, output],
      extra
    );
  return { dir, input, output, mock, run, render };
}

test('Docker rendering normalizes duplicate and quoted keys without evaluating the source', (t) => {
  const { dir, input, output, render } = fixture(t);
  const result = render();
  assert.equal(result.status, 0, result.stderr);
  const rendered = fs.readFileSync(output, 'utf8');
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(input, 'utf8'), settings);
  assert.ok(rendered.includes('POLY_BUILDER_SECRET=literal$()#x==\n'));
  assert.ok(rendered.includes('DATABASE_URL=postgresql://example/?sslmode=require&x=y\n'));
  assert.ok(rendered.includes('POLY_BUILDER_PASSPHRASE=$(touch should-not-exist)\n'));
  assert.ok(!fs.existsSync(path.join(dir, 'should-not-exist')));
  assert.match(rendered, /^CHAINWORKER_MODE=settlement-only$/m);
  assert.doesNotMatch(rendered, /GCP_|obsolete/);
  assert.equal(result.stderr + result.stdout, '');
});

test('mode must be explicit to place new orders and can be overridden for settlement', (t) => {
  const { input, output, render } = fixture(t);
  fs.appendFileSync(input, 'CHAINWORKER_MODE=full\n');
  assert.equal(render().status, 0);
  assert.match(fs.readFileSync(output, 'utf8'), /^CHAINWORKER_MODE=full$/m);
  assert.equal(render({ CHAINWORKER_MODE: 'settlement-only' }).status, 0);
  assert.match(fs.readFileSync(output, 'utf8'), /^CHAINWORKER_MODE=settlement-only$/m);
  assert.notEqual(render({ CHAINWORKER_MODE: 'typo' }).status, 0);
});

test('missing or invalid credentials fail before writing or disclosing values', (t) => {
  const { input, output, render } = fixture(t);
  for (const bad of ['DATABASE_URL=', 'SECRET="unterminated', 'SECRET="first\nsecond"', 'X=a\0b']) {
    fs.writeFileSync(input, settings + bad);
    const result = render();
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr + result.stdout, /literal|unterminated|first|example\.test/);
    assert.equal(fs.existsSync(output), false);
  }
});

test('local generation fills only missing worker settings, including relayer and RPC', (t) => {
  const { dir } = fixture(t);
  const worker = path.join(dir, 'apps/chainworker');
  const web = path.join(dir, 'apps/web');
  for (const subdir of [worker, web]) fs.mkdirSync(subdir, { recursive: true });
  fs.writeFileSync(path.join(worker, '.env'), 'DATABASE_URL=worker\n');
  fs.writeFileSync(path.join(dir, '.env'), settings);
  fs.writeFileSync(path.join(web, '.env'), 'POLYGON_RPC_URL=test-rpc\nAPP_SESSION_SECRET=other\n');
  generateLocal(worker);
  const generated = fs.readFileSync(path.join(worker, '.env'), 'utf8');
  const parsed = parseEnvFile(generated);
  assert.equal(parsed.get('POLYMARKET_RELAYER_URL'), 'https://example.test/');
  assert.equal(parsed.get('POLYGON_RPC_URL'), 'test-rpc');
  assert.equal(parsed.get('DATABASE_URL'), 'worker');
  assert.equal(parsed.get('CHAINWORKER_MODE'), 'settlement-only');
  assert.equal(parsed.get('POLY_BUILDER_SECRET'), 'literal$()#x==');
  assert.equal(parsed.has('APP_SESSION_SECRET'), false);
});

test('deployment checks image support before replacing worker and cleans up both env files', (t) => {
  const { dir, input, mock, run } = fixture(t);
  mock(
    'gcloud',
    `
case "$1 $2" in
  "compute ssh") bash -c "$7" ;;
  "auth print-access-token") echo fake-token ;;
  *) exit 2 ;;
esac`
  );
  mock(
    'docker',
    `
echo "$*" >> "$FIXTURE/docker.calls"
case "$1" in
  image) echo "$MODES" ;;
  login) cat >/dev/null ;;
  create)
    while [[ "$1" != --env-file ]]; do shift; done
    cp "$2" "$FIXTURE/rendered"
    echo example-id ;;
  container)
    if [[ "$*" == *".Mounts"* ]]; then echo "$PILOT"; else echo healthy; fi ;;
  run) exit "$PREFLIGHT" ;;
esac`
  );
  mock('id', 'test "$*" = "-g prediction-treasury"; echo 999');
  const deploy = (modes, pilot = '', preflight = 0) =>
    run('bash', [path.join(__dirname, '..', 'deploy.sh')], {
      MODES: modes,
      PILOT: pilot,
      PREFLIGHT: String(preflight),
      DEPLOY_ENV_FILE: input,
      CHAINWORKER_ENV_FILE: input,
      SKIP_BUILD_PUSH: 'true',
    });
  const calls = () => fs.readFileSync(path.join(dir, 'docker.calls'), 'utf8');
  assert.notEqual(deploy('legacy').status, 0);
  assert.doesNotMatch(calls(), /^(stop|create|start|rm) /m);
  const result = deploy('settlement-only,full');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr + result.stdout + calls(), /literal|obsolete|example\.test/);
  assert.match(calls(), /--log-driver json-file --log-opt max-size=10m --log-opt max-file=3/);
  assert.match(calls(), /create .*\ncontainer inspect .*\nstop .*\nrm .*\nrename .*\nstart /);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'rendered'), 'utf8'), /obsolete|GCP_/);
  assert.doesNotMatch(calls(), /PREDICTOR_TRADING_POLICY_FILE/);

  const policy = '/etc/prediction-treasury/trading';
  for (const [mount, preflight] of [
    ['/etc/prediction-treasury', 0],
    [policy, 1],
  ]) {
    fs.writeFileSync(path.join(dir, 'docker.calls'), '');
    assert.notEqual(deploy('settlement-only,full', mount, preflight).status, 0);
    assert.doesNotMatch(calls(), /^(stop|create|start|rm) /m);
  }
  fs.writeFileSync(path.join(dir, 'docker.calls'), '');
  const pilot = deploy('settlement-only,full', policy);
  assert.equal(pilot.status, 0, pilot.stderr);
  assert.match(calls(), /^run --rm --network none .*\/trading:ro /m);
  assert.match(
    calls(),
    /^create --volume \/etc\/prediction-treasury\/trading:\/trading:ro --group-add 999 --env PREDICTOR_TRADING_POLICY_FILE=\/trading\/policy.json /m
  );
  assert.doesNotMatch(calls(), /tap\.cred|runner\.env|AGENT_TAP/);
  assert.equal(
    fs.readdirSync(dir).some((name) => name.startsWith('tmp.')),
    false
  );
});

test('Ops Agent merge preserves unrelated sections, rejects conflicts, and rolls back on failure', (t) => {
  const { dir, run, mock } = fixture(t);
  if (run('python3', ['-c', 'import yaml']).status !== 0) return t.skip('requires python3-yaml');
  const script = fs.readFileSync(path.join(__dirname, '..', 'vm-setup.sh'), 'utf8');
  const python = script.split("<<'PY'\n")[1].split('\nPY\n')[0];
  const config = path.join(dir, 'config.yaml');
  mock('systemctl', 'exit "$EXIT_CODE"');
  const merge = (code = 0) => run('python3', ['-c', python, config], { EXIT_CODE: String(code) });
  const before =
    'metrics:\n  service:\n    pipelines: {}\nlogging:\n  receivers:\n    app:\n      type: syslog\n';
  fs.writeFileSync(config, before);
  assert.notEqual(merge(1).status, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), before);
  const result = merge();
  assert.equal(result.status, 0, result.stderr);
  const after = fs.readFileSync(config, 'utf8');
  assert.match(after, /type: syslog/);
  assert.match(after, /metrics:/);
  assert.match(after, /type: parse_json/);
  assert.equal(merge().status, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), after);
  const conflict = 'logging:\n  receivers:\n    docker:\n      type: other\n';
  fs.writeFileSync(config, conflict);
  assert.notEqual(merge().status, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), conflict);
});

test('image health follows the last heartbeat with allowance for slow polling', (t) => {
  const { dir, run } = fixture(t);
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
  const probe = JSON.parse(dockerfile.match(/^  CMD (\[.*\])$/m)[1]);
  const pathToHeartbeat = path.join(dir, 'chainworker-heartbeat');
  const check = (interval) =>
    run(probe[0], [probe[1], probe[2].replace('/tmp/chainworker-heartbeat', pathToHeartbeat)], {
      CHAINWORKER_POLL_INTERVAL_MS: interval,
    });
  assert.notEqual(check('30000').status, 0);
  fs.writeFileSync(pathToHeartbeat, '');
  assert.equal(check('30000').status, 0);
  const stale = new Date(Date.now() - 360_000);
  fs.utimesSync(pathToHeartbeat, stale, stale);
  assert.notEqual(check('30000').status, 0);
  assert.notEqual(check('Infinity').status, 0);
  assert.equal(check('180000').status, 0);
});
