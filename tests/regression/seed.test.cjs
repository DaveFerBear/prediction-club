'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db } = require('./fixtures.cjs');
const { localSeedTarget, seedDemo } = require('../../packages/db/src/seed');

test('seed requires a dedicated loopback URL and refuses host overrides', () => {
  const local = 'postgresql://localhost/demo';
  assert.equal(localSeedTarget(local), local);
  for (const value of [
    undefined,
    'postgresql://shared.invalid/demo',
    local + '?host=shared.invalid',
    'postgres://localhost@shared.invalid/demo',
  ]) {
    assert.throws(() => localSeedTarget(value));
  }
});

test('seed creates demo records once and refuses to replace existing activity', async () => {
  await seedDemo(db);
  const snapshot = () =>
    Promise.all([
      db.club.count(),
      db.user.count(),
      db.ledgerEntry.findMany({ select: { id: true, amount: true }, orderBy: { id: 'asc' } }),
    ]);
  const before = await snapshot();
  assert.ok(before[0] > 0 && before[1] > 0 && before[2].length > 0);
  await assert.rejects(seedDemo(db), /empty database/);
  assert.deepEqual(await snapshot(), before);
});
