import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoundMember } from './types/chainworker-db';
import { failureSummary, recordHeartbeat, redeemMembers, workerMode } from './worker-state';

test('default is settlement-only, full needs an explicit opt-in', () => {
  assert.equal(workerMode(undefined), 'settlement-only');
  assert.equal(workerMode('full'), 'full');
  assert.throws(() => workerMode('FULL'));
  assert.throws(() => workerMode(''));
});

test('heartbeat indicates round failures and updates only on successful file write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chainworker-test-'));
  try {
    const path = join(dir, 'heartbeat');
    assert.match(await recordHeartbeat(0, path), /heartbeat ok=true failures=0/);
    assert.ok(Number(await readFile(path, 'utf8')) > 0);
    assert.match(await recordHeartbeat(2, path), /heartbeat ok=false failures=2/);
    await assert.rejects(recordHeartbeat(0, dir));
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('credential-bearing errors stay out of logs', () => {
  assert.equal(failureSummary(Object.assign(new Error('secret'), { code: 'P1001' })), 'P1001');
  assert.doesNotMatch(failureSummary(new Error('postgresql://user:secret@host/db')), /secret/);
  assert.doesNotMatch(failureSummary(new Error('bad secret value')), /secret/);
  assert.equal(failureSummary(new Error('No safe found')), 'No safe found');
});

test('repair CLI honors explicit configuration, hides SDK logs and exits nonzero on a failed round', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chainworker-cli-'));
  try {
    const cwd = join(dir, 'apps', 'chainworker');
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, '.env'), 'DATABASE_URL=file-value\n');
    // Inject the test singleton before the CLI loads the database package.
    // Neither Prisma nor a real wallet or RPC connection is needed here.
    const fixture = join(dir, 'mock.cjs');
    await writeFile(
      fixture,
      `
      require('node:net').Socket.prototype.connect = () => { throw Error('Network disabled') };
      global.fetch = async () => { throw Error('HTTP disabled') };
      global.prisma = {
        predictionRound: {
          async findMany({ where }) {
            if (process.env.DATABASE_URL !== 'operator-value' || where.id !== 'fixture')
              throw Error('Unexpected configuration');
            console.log('Signed Safe payload', { signature: 'sensitive-signature' });
            console.error('sensitive-headers');
            return [{ id: 'fixture', status: 'SETTLED', conditionId: 'invalid' }];
          }
        },
        async $disconnect() {}
      };
    `
    );
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [
          '--import',
          require.resolve('tsx'),
          '--require',
          fixture,
          join(__dirname, 'scripts/redeem-historical-payouts.ts'),
          ...args,
        ],
        {
          cwd,
          encoding: 'utf8',
          timeout: 15000,
          env: { NODE_ENV: 'test', DATABASE_URL: 'operator-value' },
        }
      );
    const failed = run('--round-id=fixture', '--execute', '--dry-run');
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stdout, /"scannedRounds":1.*"failedRounds":1.*"dryRun":true/);
    assert.match(failed.stderr, /Historical redemption round failed/);
    assert.doesNotMatch(failed.stdout + failed.stderr, /sensitive|operator-value|file-value/);
    const invalid = run('--round-id', 'fixture', '--execute');
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Use --execute/);
    assert.doesNotMatch(invalid.stdout, /scan starting/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const member = (id: string) =>
  ({ id, userId: id, redeemedAmount: '0', commitAmount: '1000000' }) as RoundMember;
const receipt = (id: string) => ({
  asset: 'pUSD' as const,
  payoutAmount: '1250000',
  redemptionTxHash: id,
  redeemedAt: new Date(),
});

test('a retry after the second wallet fails reuses the first confirmed receipt', async () => {
  const members = [member('1'), member('2')];
  const attempts: string[] = [];
  const redeem = async (m: RoundMember) => {
    attempts.push(m.id);
    if (attempts.length === 2) throw new Error('temporary failure');
    return receipt(m.id);
  };
  const save = async (id: string, payment: ReturnType<typeof receipt>) => {
    Object.assign(members.find((m) => m.id === id)!, {
      redemptionTxHash: payment.redemptionTxHash,
      redeemedAt: payment.redeemedAt,
      redeemedAmount: payment.payoutAmount,
      settledAt: payment.redeemedAt,
    });
  };
  await assert.rejects(redeemMembers(members, redeem, save), /temporary failure/);
  const payouts = await redeemMembers(members, redeem, save);
  assert.deepEqual(attempts, ['1', '2', '2']);
  assert.deepEqual(
    payouts.map((p) => [p.asset, p.pnlAmount]),
    [
      ['pUSD', '250000'],
      ['pUSD', '250000'],
    ]
  );
});

test('inconsistent checkpoints and missing receipts cannot be settled', async () => {
  const m = member('1');
  const redeem = async () => null;
  const save = async () => assert.fail('must not checkpoint a missing payout');
  await assert.rejects(redeemMembers([m], redeem, save), /No verified payout/);
  m.redemptionTxHash = 'tx';
  await assert.rejects(redeemMembers([m], redeem, save), /Inconsistent/);
});
