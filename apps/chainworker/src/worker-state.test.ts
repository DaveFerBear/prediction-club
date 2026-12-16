import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
