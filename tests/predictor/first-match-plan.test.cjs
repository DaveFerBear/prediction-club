'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scheduledSlugs } = require('@prediction-club/shared');
const {
  FAN_ROSTER,
  loadRoster,
  MAX_SOURCE_AGE_MS,
  predictionId,
} = require('@prediction-club/shared/predictions');
const {
  eligibleReceipt,
  originalClubs,
} = require('../../apps/web/src/scripts/agents/first-match-plan.ts');

const creatorId = 'creator';
const sender = '0x' + '11'.repeat(20);
const rows = loadRoster(FAN_ROSTER).clubs.map(({ clubSlug: slug }, index) => ({
  id: 'club-' + index,
  slug,
  creatorId,
  createdAt: '2026-12-01T12:00:00.123Z',
}));
const manifest = { creatorId, sender, rows };
const origins = {
  trustedCreatorIds: [creatorId],
  clubs: rows.map(({ id: clubId }) => ({ clubId, creatorId })),
};
const batch = originalClubs(manifest, origins);
const getClub = (slug) => batch.clubs.get(rows.find((row) => row.slug === slug).id);

test('the original 986 clubs match both manifests and the fixed X roster', () => {
  assert.equal(batch.clubs.size, 986);
  assert.equal(batch.sender, sender);
  assert.deepEqual(getClub('elon').authors, [{ authorId: '44196397', handle: 'elonmusk' }]);
  assert.equal(getClub('all-in').authors.length, 4);
  assert.ok(rows.every(({ slug }) => !scheduledSlugs.includes(slug)));
});

test('incomplete, duplicated, substituted and untrusted creation records fail closed', () => {
  for (const edit of [
    (m) => m.rows.pop(),
    (m) => (m.rows[0].slug = scheduledSlugs[0]),
    (m) => (m.rows[0].slug = m.rows[1].slug),
    (m) => (m.rows[0].id = m.rows[1].id),
    (m) => (m.rows[0].creatorId = 'other'),
    (_, o) => (o.trustedCreatorIds[0] = 'other'),
    (_, o) => (o.clubs[0].creatorId = 'other'),
    (_, o) => (o.clubs[0].clubId = o.clubs[1].clubId),
  ]) {
    const m = structuredClone(manifest),
      o = structuredClone(origins);
    edit(m, o);
    assert.throws(() => originalClubs(m, o), String(edit));
  }
});

const agent = 'agent';
const enabledAt = '2026-12-05T12:00:00.012Z';
const start = Date.parse(enabledAt);
function fixture(slug = 'elon', authorIndex = 0, posted = start) {
  const original = getClub(slug);
  const profile = {
    id: original.id,
    slug,
    isPublic: true,
    createdByUserId: creatorId,
    createdAt: new Date(original.createdAt),
    members: [{ userId: agent }],
    xAccounts: original.authors.map((a) => ({ ...a, status: 'ACTIVE' })),
  };
  const payload = {
    clubSlug: slug,
    source: {
      ...original.authors[authorIndex],
      postId: String((BigInt(posted - 1288834974657) << 22n) + 3123n),
      postedAt: new Date(posted).toISOString(),
    },
    marketId: '123',
    outcome: 'Yes',
    rulesDigest: 'a'.repeat(64),
    matchKind: 'direct',
    forecast: 'The device ships today.',
    rationale: 'Shipping deadline matches.',
  };
  const row = {
    clubId: original.id,
    payload,
    id: predictionId(payload),
    createdAt: new Date(start),
    expiresAt: new Date(posted + MAX_SOURCE_AGE_MS),
    processedAt: null,
  };
  const eligible = (now = start) => eligibleReceipt(row, profile, original, agent, enabledAt, now);
  return { row, payload, profile, eligible };
}

test('each All-In host can trigger the same club even with different handle casing or roster order', () => {
  for (let i = 0; i < 4; i++) {
    const { profile, payload, eligible } = fixture('all-in', i);
    profile.xAccounts[i].status = 'DORMANT';
    profile.xAccounts.reverse();
    payload.source.handle = payload.source.handle.toUpperCase();
    assert.equal(eligible(), true);
  }
  const { profile, eligible } = fixture('all-in', 1);
  profile.xAccounts.pop();
  assert.equal(eligible(), false);
});

test('private, reassigned, recreated and re-linked clubs and unauthorized authors are ineligible', () => {
  for (const edit of [
    (p) => (p.isPublic = false),
    (p) => (p.createdByUserId = 'other'),
    (p) => (p.createdAt = new Date(start)),
    (p) => (p.id = 'other'),
    (p) => (p.slug = 'other'),
    (p) => (p.members = []),
    (p) => (p.members[0].userId = 'other'),
    (p) => (p.xAccounts[0].status = 'DISABLED'),
    (p) => (p.xAccounts[0].authorId = null),
    (p) => (p.xAccounts[0].handle = 'other'),
    (p) => p.xAccounts.push({ ...p.xAccounts[0] }),
    (p, s) => (s.authorId = '123'),
    (p, s) => (s.handle = 'other'),
    (p, s) => {
      p.xAccounts[0].handle = s.handle = 'replacement';
    },
  ]) {
    const { profile, payload, eligible } = fixture();
    edit(profile, payload.source);
    assert.equal(eligible(), false, String(edit));
  }
});

test('only an unprocessed, well-formed receipt matching its ID, club and post timestamp qualifies', () => {
  for (const edit of [
    (r) => (r.processedAt = new Date(start)),
    (r) => (r.clubId = 'other'),
    (r) => (r.id = 'other'),
    (r) => (r.payload.marketId = '321'),
    (r) => (r.payload.commitAmount = '2000000'),
    (r) => (r.payload.source.postId = 'invalid'),
    (r) => (r.payload.source.postedAt = new Date(start + 1).toISOString()),
    (r) => {
      r.payload.clubSlug = 'other';
      r.id = predictionId(r.payload);
    },
  ]) {
    const { row, eligible } = fixture();
    edit(row);
    assert.equal(eligible(), false, String(edit));
  }
});

test('activation is inclusive, expiry is exclusive, and both lifetime and future skew are bounded', () => {
  assert.equal(fixture('elon', 0, start - 1).eligible(), false);
  const { row, eligible } = fixture();
  assert.equal(eligible(), true);
  assert.equal(eligible(start + MAX_SOURCE_AGE_MS - 1), true);
  assert.equal(eligible(start + MAX_SOURCE_AGE_MS), false);
  row.createdAt = new Date(start - 1);
  assert.equal(eligible(), false);
  row.createdAt = new Date(start + 60001);
  assert.equal(eligible(), false);
  row.createdAt = new Date(start);
  row.expiresAt = new Date(start + MAX_SOURCE_AGE_MS + 1);
  assert.equal(eligible(), false);
  row.expiresAt = new Date(start + 1000);
  assert.equal(eligible(start + 999), true);
  assert.equal(eligible(start + 1000), false);
  row.createdAt = row.expiresAt;
  assert.equal(eligible(), false);
  assert.equal(fixture('elon', 0, start + 60000).eligible(), true);
  assert.equal(fixture('elon', 0, start + 60001).eligible(), false);
});
