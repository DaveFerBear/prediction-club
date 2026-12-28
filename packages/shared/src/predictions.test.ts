import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fanAccounts } from './fan-accounts';
import {
  FAN_ROSTER,
  loadRoster,
  loadClubs,
  marketSnapshot,
  predictionId,
  predictionSchema,
  rulesDigest,
} from './predictions';

const account = { authorId: '42', handle: 'example' };
const club = { clubSlug: 'example-club', accounts: [account] };
const postedAt = '2026-01-02T00:00:00Z';
const gamma = {
  id: '234',
  conditionId: '0x' + 'a'.repeat(64),
  active: true,
  version: 'v1',
  closed: false,
  acceptingOrders: true,
  startDate: '2026-01-01T00:00:00Z',
  endDate: '2026-01-03T00:00:00Z',
  question: 'Will it launch?',
  description: 'Resolves on first shipment.',
  outcomes: '["Yes","No"]',
  clobTokenIds: ['123', '456'],
};
const snapshot = (overrides = {}) =>
  marketSnapshot({ ...gamma, ...overrides }, postedAt, Date.parse(postedAt));

test('rosters allow the same X account across clubs but reject ambiguous routing', () => {
  const read = (other: unknown) => loadClubs(JSON.stringify([club, other]));
  const other = { ...club, clubSlug: 'another' };
  assert.equal(read(other)[1].matching, 'standard');
  assert.throws(() => read(club));
  assert.throws(() => read({ ...other, accounts: [{ ...account, authorId: '43' }] }));
  assert.throws(() => read({ ...other, accounts: [account, account] }));
  assert.deepEqual(loadClubs(), []);
});

test('only open CTF markets already listed at the post timestamp qualify', () => {
  assert.ok(snapshot());
  for (const bad of [
    { version: 'v2' },
    { active: false },
    { closed: true },
    { acceptingOrders: false },
    { archived: true },
    { acceptingOrdersTimestamp: '2026-01-02T00:01:00Z' },
    { startDate: null },
    { endDate: postedAt },
    { outcomes: '[' },
    { outcomes: ['A', 'A'] },
    { clobTokenIds: ['42'] },
    { conditionId: null },
  ])
    assert.equal(snapshot(bad), null);
  assert.equal(marketSnapshot(gamma, postedAt, Date.parse(gamma.endDate)), null);
});

test('rule digests ignore prices, preserve the order of sides, and detect contract changes', () => {
  const digest = rulesDigest(snapshot()!);
  assert.equal(rulesDigest(snapshot({ outcomes: ['Yes', 'No'], bestBid: 0.99 })!), digest);
  for (const change of [
    { outcomes: ['No', 'Yes'] },
    { description: 'New rules.' },
    { endDate: '2026-02-01' },
  ]) {
    assert.notEqual(rulesDigest(snapshot(change)!), digest);
  }
});

test('strict submission schema and stable identity independent of interpretation', () => {
  const p = predictionSchema.parse({
    clubSlug: club.clubSlug,
    source: { ...account, postId: '99', postedAt },
    marketId: gamma.id,
    outcome: 'Yes',
    forecast: 'Launch',
    matchKind: 'direct',
    rationale: 'Deadline matches',
    rulesDigest: rulesDigest(snapshot()!),
  });
  assert.equal(predictionId(p), predictionId({ ...p, outcome: 'No' }));
  assert.notEqual(predictionId(p), predictionId({ ...p, marketId: '124' }));
  assert.throws(() => predictionSchema.parse({ ...p, commitAmount: '1000000' }));
  assert.throws(() => predictionSchema.parse({ ...p, source: { ...p.source, adminUserId: 'a' } }));
});

test('bundled roster pins every active user, holds inaccessible profiles and preserves the pilots', () => {
  const { clubs, intervals, total } = loadRoster(FAN_ROSTER);
  const handles = clubs.flatMap((c) => c.accounts.map((a) => a.handle.toLowerCase()));
  assert.equal(total, 1000);
  assert.equal(new Set(fanAccounts.map(([h]) => h.toLowerCase())).size, total);
  assert.equal(clubs.length, 986);
  assert.ok(clubs.every((c) => !c.clubSlug.endsWith('-predicts') && c.clubSlug !== 'create'));
  assert.equal(intervals.size, 989);
  assert.equal(new Set(handles).size, intervals.size);
  const n = (interval: number) => [...intervals.values()].filter((v) => v === interval).length;
  assert.deepEqual([n(40), n(240), n(1440)], [39, 885, 65]);
  for (const [handle, authorId, minutes] of fanAccounts) {
    if (!minutes) assert.ok(!handles.includes(handle.toLowerCase()));
    else assert.equal(intervals.get(authorId!), minutes);
  }
  assert.deepEqual(clubs.find((c) => c.clubSlug === 'elon')?.accounts, [
    { authorId: '44196397', handle: 'elonmusk' },
  ]);
  assert.deepEqual(
    clubs
      .find((c) => c.clubSlug === 'all-in')
      ?.accounts.map((a) => a.handle)
      .sort(),
    ['DavidSacks', 'Jason', 'chamath', 'friedberg']
  );
  assert.throws(() => loadRoster('{"roster":"unexpected"}'));
  assert.throws(() => loadRoster('{"roster":"fan-clubs-1000","additional":true}'));
});
