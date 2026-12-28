'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { db } = require('./fixtures.cjs');
const { NextRequest } = require('next/server');
const { GET } = require('@/app/api/clubs/public/route');

async function search(q, page = 1, pageSize = 10) {
  const url = new URL('https://fixture.invalid/api/clubs/public');
  url.search = new URLSearchParams({ q, page, pageSize }).toString();
  const response = await GET(new NextRequest(url));
  assert.equal(response.status, 200);
  const { items, total, hasMore } = (await response.json()).data;
  return { slugs: items.map((club) => club.slug), total, hasMore };
}

test('public search matches names and roster handles, never private clubs or unrelated descriptions', async () => {
  await db.club.createMany({
    data: [
      { slug: 'local', name: 'Weekend Watch', description: 'Following @elonmusk', isPublic: true },
      { slug: 'dr-singularity', name: 'Futures', isPublic: true },
      { slug: 'elon', name: 'Elon Musk', isPublic: false },
    ],
  });

  assert.deepEqual((await search('  eKeNd Wa  ')).slugs, ['local']);
  assert.deepEqual((await search('DR_SING')).slugs, ['dr-singularity']);
  assert.deepEqual((await search('@dr_singularity')).slugs, ['dr-singularity']);
  for (const q of ['Elon Musk', '@elonmusk', 'Following', 'Week_nd', '%']) {
    assert.deepEqual(await search(q), { slugs: [], total: 0, hasMore: false }, q);
  }
});

test('an exact host handle ranks ahead of a newer partial match before pagination', async () => {
  await db.club.createMany({
    data: [
      { slug: 'all-in', name: 'All-In', isPublic: true, createdAt: new Date('2020-01-01') },
      { slug: 'jasonlk', name: 'SaaStr', isPublic: true, createdAt: new Date('2021-01-01') },
    ],
  });

  for (const q of [
    '@davidsacks',
    'chamath',
    '@Friedberg',
    'Jason Calacanis',
    'David Sacks',
    'All In',
  ]) {
    assert.deepEqual((await search(q)).slugs, ['all-in'], q);
  }
  const first = await search('@JaSoN', 1, 1);
  const second = await search('@JaSoN', 2, 1);
  assert.deepEqual(first, { slugs: ['all-in'], total: 2, hasMore: true });
  assert.deepEqual(second, { slugs: ['jasonlk'], total: 2, hasMore: false });
});

test('the public directory defaults to 36 clubs and keeps page boundaries stable', async () => {
  await db.club.createMany({
    data: Array.from({ length: 38 }, (_, i) => ({
      slug: 'weeknight-' + i,
      name: 'Weeknight ' + i,
      isPublic: true,
    })),
  });
  const read = async (params) => {
    const res = await GET(new NextRequest('https://fixture.invalid/api/clubs/public' + params));
    assert.equal(res.status, 200);
    return (await res.json()).data;
  };
  assert.equal((await read('')).items.length, 36);
  const first = await read('?q=weeknight');
  const second = await read('?q=weeknight&page=2');
  assert.equal(first.total, 38);
  assert.equal(first.items.length, 36);
  assert.equal(first.hasMore, true);
  assert.equal(second.items.length, 2);
  assert.equal(second.hasMore, false);
  assert.equal(new Set([...first.items, ...second.items].map((c) => c.id)).size, 38);
});
