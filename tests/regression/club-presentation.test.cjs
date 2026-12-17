'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, ctx, request, addr, round } = require('./fixtures.cjs');
const { ClubController } = require('@/controllers/ClubController');
const { memberAlias } = require('@/lib/display-name');
const { aiModelForClub } = require('@/lib/ai-managers');
const detail = require('@/app/api/clubs/[slug]/route');
const home = require('@/app/api/home/route');

test('public rosters keep the same club alias without exposing a handle or wallet fallback', async () => {
  const { slug } = ctx.params;
  await db.club.update({ where: { slug }, data: { isPublic: true } });
  await db.user.update({ where: { id: 'member' }, data: { email: 'sensitivealias@example.org' } });
  const read = async (viewer) => {
    const res = await detail.GET(request(viewer), ctx);
    assert.equal(res.status, 200);
    return (await res.json()).data.members;
  };
  const guest = await read(null);
  const member = await read('member');
  assert.equal(guest.length, 2);
  for (const row of guest) {
    const { id, displayName } = row.user;
    assert.match(displayName, /^[A-Za-z]+ [A-Za-z]+ [0-9]+$/);
    assert.equal(row.user.walletAddress, null);
    assert.equal(member.find((m) => m.user.id === id).user.displayName, displayName);
    assert.ok(!JSON.stringify(row).toLowerCase().includes('sensitivealias'));
    assert.ok(!Object.hasOwn(row.user, 'email'));
  }
  await db.user.update({
    where: { id: 'member' },
    data: { email: null, walletAddress: addr(546) },
  });
  const after = await read('visitor');
  assert.deepEqual(after, guest);
  assert.notEqual(memberAlias('club-a'), memberAlias('club-b'));
});

test('an enabled agent is disclosed consistently without returning configuration or prompts', async () => {
  const config = require('../../apps/web/src/scripts/agents/agents.json');
  const agent = config.agents.find((a) => a.enabled);
  const slug = agent?.clubSlug ?? 'unmanaged';
  const expected = agent?.model.toUpperCase() ?? null;
  assert.equal(aiModelForClub('unmanaged'), null);
  for (const disabled of config.agents.filter((a) => !a.enabled))
    assert.equal(aiModelForClub(disabled.clubSlug), null);
  await db.club.create({
    data: {
      slug,
      name: 'Test agent',
      isPublic: true,
      members: { create: [{ userId: 'admin', role: 'ADMIN' }] },
    },
  });
  const views = [
    await ClubController.getForViewer(slug, null),
    (await ClubController.listPublic()).items.find((c) => c.slug === slug),
    (await ClubController.listForUser({ userId: 'admin' })).items.find((c) => c.slug === slug),
    (await (await home.GET()).json()).data.clubs.find((c) => c.slug === slug),
  ];
  for (const view of views) {
    assert.equal(view.aiModel, expected);
    assert.doesNotMatch(JSON.stringify(view), /prompt|systemMessage|temperature|maxTokens/i);
  }
});

test('open prediction counts include older positions but exclude cancelled and previously paid rounds', async () => {
  const slug = ctx.params.slug;
  const { id } = await round('older', 'COMMITTED', { time: new Date(2023, 0, 1) });
  await round('paid', 'RESOLVED');
  await db.predictionRound.update({ where: { id: 'paid' }, data: { settledAt: new Date() } });
  for (let n = 0; n < 21; n++) await round('closed-' + n, 'CANCELLED');
  const club = await ClubController.getForViewer(slug, 'admin');
  assert.equal(
    club.predictionRounds.some((r) => r.id === id),
    false
  );
  assert.equal(club.activePredictionCount, 2); // Includes the pending fixture.
  assert.equal(club._count.predictionRounds, 24);
});
