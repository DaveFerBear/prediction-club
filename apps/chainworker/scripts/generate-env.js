const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Only these non-secret settings may cross into the deployment shell.
const deployKeys = new Set([
  'GCP_PROJECT_ID',
  'GCP_ZONE',
  'GCP_VM_NAME',
  'GCP_VM_USER',
  'GCP_ARTIFACT_REGION',
  'GCP_ARTIFACT_REPO',
  'GCP_IMAGE_NAME',
  'GCP_IMAGE_TAG',
  'DOCKER_BUILD_PLATFORM',
  'SKIP_BUILD_PUSH',
  'SERVICE_NAME',
  'CHAINWORKER_ENV_FILE',
  'REMOTE_DOCKER_USE_SUDO',
  'ADD_DOCKER_GROUP',
]);

const requiredKeys = [
  'DATABASE_URL',
  'TURNKEY_API_PUBLIC_KEY',
  'TURNKEY_API_PRIVATE_KEY',
  'POLY_BUILDER_API_KEY',
  'POLY_BUILDER_SECRET',
  'POLY_BUILDER_PASSPHRASE',
  'POLYMARKET_RELAYER_URL',
];

// The format is one literal assignment per line. Never evaluate shell syntax.
// Keep the last assignment, matching local dotenv behavior on duplicate keys.
function parseEnvFile(content) {
  const env = new Map();
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*)$/.exec(line);
    if (!match || /[\r\0]/.test(raw)) {
      throw new Error(`Invalid env assignment on line ${index + 1}`);
    }
    const [, key, token] = match;
    if (/^['"`]/.test(token)) {
      const quoted = /^(['"`])(.*?)\1\s*(?:#.*)?$/.exec(token);
      if (!quoted) throw new Error(`Invalid or multiline quoted value for ${key}`);
      env.set(key, quoted[2]);
    } else {
      env.set(key, token.replace(/\s+#.*$/, '').trimEnd());
    }
  }
  return env;
}

function readEnv(filename) {
  return parseEnvFile(fs.readFileSync(filename, 'utf8'));
}

function writeEnv(filename, env, docker) {
  const lines = [];
  for (const [key, value] of env) {
    // Docker treats wrapping quotes as data. Keep dotenv quoting only for local
    // values that would otherwise be truncated or stripped by the app.
    const wrap = !docker && (value.trim() !== value || /#|^['"`]/.test(value));
    lines.push(`${key}=${wrap ? `'${value}'` : value}`);
  }

  const temp = `${filename}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(temp, filename);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function generateLocal(workerDir) {
  const filename = path.join(workerDir, '.env');
  const env = fs.existsSync(filename) ? readEnv(filename) : new Map();
  for (const rel of ['../../.env', '../web/.env']) {
    const sourcePath = path.resolve(workerDir, rel);
    if (!fs.existsSync(sourcePath)) continue;
    const source = readEnv(sourcePath);
    for (const key of [
      ...requiredKeys,
      'TURNKEY_API_BASE_URL',
      'POLYMARKET_BUILDER_CODE',
      'POLYGON_RPC_URL',
      'NEXT_PUBLIC_POLYGON_RPC_URL',
    ]) {
      if (!env.has(key) && source.has(key)) env.set(key, source.get(key));
    }
  }

  const defaults = {
    TURNKEY_API_BASE_URL: 'https://api.turnkey.com',
    CHAINWORKER_MODE: 'settlement-only',
    CHAINWORKER_POLL_INTERVAL_MS: '30000',
    CHAINWORKER_BATCH_SIZE: '25',
    POLYMARKET_CLOB_URL: 'https://clob.polymarket.com',
    POLYMARKET_CHAIN_ID: '137',
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!env.has(key)) env.set(key, value);
  }

  writeEnv(filename, env, false);
  console.log(`Wrote: ${filename}`);
}

function renderDocker(input, output) {
  if (path.resolve(input) === path.resolve(output)) {
    throw new Error('Use a separate Docker env file');
  }
  const env = readEnv(input);
  const missing = requiredKeys.filter((key) => !env.get(key)?.trim());
  if (missing.length) throw new Error(`Missing worker settings: ${missing.join(', ')}`);
  const mode = process.env.CHAINWORKER_MODE ?? env.get('CHAINWORKER_MODE') ?? 'settlement-only';
  if (mode !== 'settlement-only' && mode !== 'full') {
    throw new Error('CHAINWORKER_MODE must be settlement-only or full');
  }
  env.set('CHAINWORKER_MODE', mode);
  for (const key of deployKeys) env.delete(key);
  env.delete('REMOTE_ENV_FILE');
  writeEnv(output, env, true);
}

function main([command, input, output]) {
  if (!command) return generateLocal(path.join(__dirname, '..'));
  if (command === '--docker' && input && output) return renderDocker(input, output);
  if (command === '--settings' && input && !output) {
    for (const [key, value] of readEnv(input)) {
      if (deployKeys.has(key)) console.log(`${key}=${value}`);
    }
    return;
  }
  throw new Error('Use no arguments, --settings INPUT, or --docker INPUT OUTPUT');
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { generateLocal, parseEnvFile };
