'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, request, ctx } = require('./fixtures.cjs');
const club = require('@/app/api/clubs/[slug]/route');
const apply = require('@/app/api/clubs/[slug]/apply/route');
const mine = require('@/app/api/clubs/[slug]/applications/me/route');
const review = require('@/app/api/clubs/[slug]/applications/[appId]/[decision]/route');

async function createClub(slug, isPublic = false) {
  await db.club.create({
    data: {
      id: slug,
      name: 'Join fixture',
      slug,
      isPublic,
      createdByUserId: 'admin',
      members: {
        create: [
          { userId: 'admin', role: 'ADMIN' },
          { userId: 'member', role: 'ADMIN' },
        ],
      },
    },
  });
  return { params: { slug } };
}

async function submit(context, message) {
  const response = await apply.POST(request('visitor', 'POST', { message }), context);
  assert.equal(response.status, 201);
  const { data } = await response.json();
  assert.equal(data.status, 'PENDING');
  return data.id;
}

async function own(context, viewer = 'visitor') {
  const response = await mine.GET(request(viewer), context);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  return (await response.json()).data;
}

function decide(context, appId, decision, admin = 'admin') {
  return review.POST(request(admin, 'POST'), { params: { ...context.params, appId, decision } });
}

test('private join request survives a reload without revealing the roster or other applicants', async () => {
  const missing = { params: { slug: 'missing' } };
  assert.equal((await mine.GET(request(null), ctx)).status, 401);
  assert.deepEqual(await own(ctx), { status: null });
  assert.deepEqual(await own(ctx), await own(missing));
  const id = await submit(ctx, 'private message');
  assert.deepEqual(await own(ctx), { status: 'PENDING' });
  assert.deepEqual(await own(ctx, 'admin'), { status: null });
  const hidden = await club.GET(request('visitor'), ctx);
  const absent = await club.GET(request('visitor'), missing);
  assert.equal(hidden.status, 404);
  assert.deepEqual(await hidden.json(), await absent.json());
  assert.equal((await decide(ctx, id, 'decline', 'visitor')).status, 404);
  assert.equal((await decide(ctx, id, 'decline', 'member')).status, 403);
  assert.equal((await decide(ctx, id, 'approve', null)).status, 401);
  assert.equal((await decide(ctx, id, 'other')).status, 404);
  const other = await createClub('unrelated');
  assert.equal((await decide(other, id, 'decline')).status, 404);
  assert.deepEqual(await own(ctx), { status: 'PENDING' });
});

test('public join request status is scoped to the current viewer', async () => {
  const context = await createClub('public-join', true);
  const status = async (viewer) => {
    const response = await club.GET(request(viewer), context);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    return (await response.json()).data.viewerApplicationStatus;
  };
  const id = await submit(context);
  assert.equal(await status('visitor'), 'PENDING');
  assert.equal(await status('admin'), null);
  assert.equal(await status(null), null);
  assert.equal((await decide(context, id, 'decline')).status, 200);
  assert.equal(await status('visitor'), 'REJECTED');
  assert.equal(await status(null), null);
});

test('declined join requests can be resubmitted without old messages or stale approvals', async () => {
  const context = await createClub('reapply');
  const id = await submit(context, 'old message');
  assert.equal((await apply.POST(request('visitor', 'POST', {}), context)).status, 409);
  assert.equal((await decide(context, id, 'decline')).status, 200);
  assert.deepEqual(await own(context), { status: 'REJECTED' });
  assert.equal((await decide(context, id, 'approve')).status, 409);
  const nextId = await submit(context);
  assert.notEqual(nextId, id);
  assert.equal((await db.application.findUniqueOrThrow({ where: { id: nextId } })).message, null);
  assert.equal((await decide(context, id, 'approve')).status, 404);
  assert.deepEqual(await own(context), { status: 'PENDING' });
  assert.equal((await decide(context, nextId, 'approve')).status, 200);
  assert.deepEqual(await own(context), { status: 'APPROVED' });
  assert.equal((await club.GET(request('visitor'), context)).status, 200);
  assert.equal((await decide(context, nextId, 'decline')).status, 409);
});

test('simultaneous join requests and conflicting decisions each have one winner', async () => {
  const context = await createClub('competing-reviews');
  const attempts = await Promise.all(
    [0, 1].map(() => apply.POST(request('visitor', 'POST', {}), context))
  );
  assert.deepEqual(attempts.map((r) => r.status).sort(), [201, 409]);
  const {
    data: { id },
  } = await attempts.find((r) => r.status === 201).json();
  const [approved, declined] = await Promise.all([
    decide(context, id, 'approve'),
    decide(context, id, 'decline', 'member'),
  ]);
  assert.deepEqual([approved.status, declined.status].sort(), [200, 409]);
  const won = approved.status === 200;
  assert.deepEqual(await own(context), { status: won ? 'APPROVED' : 'REJECTED' });
  const active = await db.clubMember.count({
    where: { clubId: context.params.slug, userId: 'visitor', status: 'ACTIVE' },
  });
  assert.equal(active, won ? 1 : 0);
});

test('a failed membership insert rolls back join request approval', async () => {
  const context = await createClub('membership-conflict');
  const id = await submit(context);
  await db.clubMember.create({ data: { userId: 'visitor', clubId: context.params.slug } });
  const response = await decide(context, id, 'approve');
  assert.equal(response.status, 409);
  assert.deepEqual(await own(context), { status: 'PENDING' });
});

test('join request admin settings accept an empty club description and preserve the name', async () => {
  const context = await createClub('clear-description');
  await db.club.update({
    where: { slug: context.params.slug },
    data: { description: 'stale text' },
  });
  const response = await club.PATCH(
    request('admin', 'PATCH', { name: 'Join fixture', description: '', isPublic: false }),
    context
  );
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.description, null);
  assert.equal(data.name, 'Join fixture');
});
