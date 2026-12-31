import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { getAddress, zeroAddress } from 'viem';
import { approvedClubIds, authorizeFunding, fundingApproval } from './funding-policy';

const club = { clubId: 'original-id', creatorId: 'founder-id' };
const other = { ...club, clubId: 'other-id' };
const origins = { trustedCreatorIds: [club.creatorId], clubs: [club, other] };
const approval = {
  ...club,
  agentUserId: 'agent-id',
  safe: getAddress('0x' + 'ab'.repeat(20)),
  approvedBy: 'operator@example.com',
  approvedAt: '2025-01-01T00:00:00Z',
  scope: 'auto' as const,
};
const sender = getAddress('0x' + 'bc'.repeat(20));
const policy = { enabled: true, sender, approvals: [approval] };
const request = { ...approval, sender };
const invalid = { code: 'INVALID_FUNDING_POLICY' };
const denied = { code: 'FUNDING_NOT_APPROVED' };
const mismatch = { code: 'FUNDING_IDENTITY_MISMATCH' };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'funding-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function file(key: string, name: string, initial: unknown) {
    const original = process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
    const path = (process.env[key] = join(dir, name));
    const write = (value: unknown) =>
      writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2), {
        mode: 0o600,
      });
    write(initial);
    return { write, path };
  }
  return {
    originsFile: file('AGENT_FUNDING_ORIGINS_FILE', 'origins.json', origins),
    policyFile: file('AGENT_FUNDING_POLICY_FILE', 'policy.json', policy),
  };
}

test('queue discovery returns only approved IDs in the requested scope and observes revocation', (t) => {
  const { policyFile } = fixture(t);
  const manual = { ...approval, ...other, safe: '0x' + 'cd'.repeat(20), scope: 'manual' };
  policyFile.write({ ...policy, approvals: [approval, manual] });
  assert.deepEqual(approvedClubIds('auto'), [club.clubId]);
  assert.deepEqual(approvedClubIds('manual'), [other.clubId]);
  policyFile.write({ ...policy, approvals: [] });
  assert.deepEqual(approvedClubIds('auto'), []);
  assert.deepEqual(approvedClubIds('manual'), []);
  policyFile.write({ ...policy, enabled: false });
  assert.throws(() => approvedClubIds('auto'), { code: 'FUNDING_DISABLED' });
});

test('reviewing a 986-club inventory grants nothing until each ID is designated', (t) => {
  const { originsFile, policyFile } = fixture(t);
  const clubs = Array.from({ length: 986 }, (_, i) => ({ ...club, clubId: 'club-' + i }));
  originsFile.write({ ...origins, clubs });
  policyFile.write({ ...policy, approvals: [] });
  assert.deepEqual(approvedClubIds('auto'), []);
  const approvals = clubs.map((record, i) => ({
    ...approval,
    ...record,
    safe: '0x' + (i + 1).toString(16).padStart(40, '0'),
  }));
  policyFile.write({ ...policy, approvals });
  assert.deepEqual(
    approvedClubIds('auto'),
    clubs.map((record) => record.clubId)
  );
  assert.throws(() => fundingApproval('club-986', 'auto'), denied);
});

test('approval pins identity, normalizes addresses and excludes other clubs and scopes', (t) => {
  const { policyFile } = fixture(t);
  assert.deepEqual(fundingApproval(club.clubId, 'auto'), request);
  assert.deepEqual(
    authorizeFunding({
      ...request,
      safe: approval.safe.toLowerCase(),
      sender: sender.toLowerCase(),
    }),
    request
  );
  assert.throws(() => authorizeFunding({ ...request, clubId: other.clubId }), denied);
  assert.throws(() => authorizeFunding({ ...request, clubId: 'recreated-id' }), denied);
  assert.throws(() => authorizeFunding({ ...request, scope: 'manual' }), denied);
  policyFile.write({ ...policy, approvals: [{ ...approval, scope: 'manual' }] });
  assert.throws(() => authorizeFunding(request), denied);
  assert.equal(authorizeFunding({ ...request, scope: 'manual' }).scope, 'manual');
});

test('a matching admin cannot substitute a creator, another member, a new Safe or a different tap', (t) => {
  fixture(t);
  for (const change of [
    { creatorId: null },
    { creatorId: 'third-party' },
    { agentUserId: 'other-member' },
    { safe: '0x' + 'cd'.repeat(20) },
    { safe: 'malformed' },
    { sender: '0x' + 'ef'.repeat(20) },
  ]) {
    assert.throws(() => authorizeFunding({ ...request, ...change }), mismatch);
  }
});

test('queued retries re-read the kill switch, revocations and reviewed origin inventory', (t) => {
  const { policyFile, originsFile } = fixture(t);
  const queued = fundingApproval(club.clubId, 'auto');
  policyFile.write({ ...policy, enabled: false });
  assert.throws(() => authorizeFunding(queued), { code: 'FUNDING_DISABLED' });
  policyFile.write({ ...policy, approvals: [] });
  assert.throws(() => authorizeFunding(queued), denied);
  policyFile.write(policy);
  for (const change of [
    { clubs: [other] },
    { clubs: [club, club] },
    { trustedCreatorIds: [] },
    { trustedCreatorIds: [club.creatorId, club.creatorId] },
    { trustedCreatorIds: ['another'], clubs: [{ ...club, creatorId: 'another' }] },
  ]) {
    originsFile.write({ ...origins, ...change });
    assert.throws(() => authorizeFunding(queued), invalid);
  }
});

test('unknown fields, future approvals, duplicate identities and ambiguous JSON fail closed', (t) => {
  const { policyFile } = fixture(t);
  for (const change of [
    { enabled: 'true' },
    { sender: zeroAddress },
    { sender: approval.safe },
    { approvals: [approval, { ...approval, ...other }] },
    {
      approvals: [approval, { ...approval, scope: 'manual', safe: '0x' + 'bc'.repeat(19) + 'aa' }],
    },
    ...[
      { approvedBy: '' },
      { approvedAt: '2099-01-01T00:00:00Z' },
      { scope: '*' },
      { clubSlug: 'original-id' },
      { agentUserId: '' },
      { safe: zeroAddress },
      { safe: '0x1234' },
    ].map((field) => ({ approvals: [{ ...approval, ...field }] })),
  ]) {
    policyFile.write({ ...policy, ...change });
    assert.throws(() => authorizeFunding(request), invalid);
  }
  policyFile.write(JSON.stringify(policy).replace('"scope":', '"scope":"manual","scope":'));
  assert.throws(() => authorizeFunding(request), invalid);
});

test('missing, relative, malformed, group-writable and linked files cannot grant access', (t) => {
  const { policyFile } = fixture(t);
  delete process.env.AGENT_FUNDING_POLICY_FILE;
  assert.throws(() => authorizeFunding(request), invalid);
  process.env.AGENT_FUNDING_POLICY_FILE = 'policy.json';
  assert.throws(() => authorizeFunding(request), invalid);
  process.env.AGENT_FUNDING_POLICY_FILE = policyFile.path;
  policyFile.write('{invalid content');
  assert.throws(() => authorizeFunding(request), { ...invalid, message: invalid.code });
  policyFile.write(policy);
  chmodSync(policyFile.path, 0o620);
  assert.throws(() => authorizeFunding(request), invalid);
  chmodSync(policyFile.path, 0o600);
  const link = policyFile.path + '.link';
  symlinkSync(policyFile.path, link);
  process.env.AGENT_FUNDING_POLICY_FILE = link;
  assert.throws(() => authorizeFunding(request), invalid);
  process.env.AGENT_FUNDING_POLICY_FILE = policyFile.path;
  delete process.env.AGENT_FUNDING_ORIGINS_FILE;
  assert.throws(() => authorizeFunding(request), invalid);
});
