'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, ctx, addr, hash, post, fakeTransfer, deposits } = require('./fixtures.cjs');

test('two simultaneous deposit confirmations for one transfer credit exactly once', async (t) => {
  const tx = hash(30);
  const calls = fakeTransfer(t, tx, { parallel: true });
  const results = await Promise.all([post(tx), post(tx)]);
  assert.ok(
    results.some((r) => r.ok),
    'No confirmation succeeded'
  );
  const rows = await deposits(tx);
  t.diagnostic(
    'Statuses ' +
      results.map((r) => r.status).join('/') +
      ', verifications ' +
      calls() +
      ', ledger credits ' +
      rows.length
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, '1000000');
  assert.ok(
    results.every((r) => r.ok || r.status === 409),
    'Retry caused an internal error'
  );
});

test('a different member cannot claim success by replaying someone else’s deposit hash', async (t) => {
  const tx = hash(31);
  fakeTransfer(t, tx);
  assert.equal((await post(tx)).status, 200);
  const other = await post(tx, 'member');
  assert.ok(
    other.status >= 400 && other.status < 500,
    'Mismatched replay status was ' + other.status
  );
  assert.deepEqual(
    (await deposits(tx)).map((d) => d.userId),
    ['admin']
  );
});

test('replay normalizes casing, detects a changed amount and preserves the original credit', async (t) => {
  const tx = hash(0xabcd);
  const calls = fakeTransfer(t, tx);
  const mixed = tx.replace('abcd', 'ABCD');
  assert.equal((await post(tx)).status, 200);
  const replay = await post(mixed);
  assert.equal((await replay.json()).data.duplicate, true);
  assert.equal((await post(tx, 'admin', '1000001')).status, 409);
  assert.equal(calls(), 1);
  assert.equal((await deposits(tx)).length, 1);
});

test('legacy mixed-case transaction IDs are recognized without contacting Polygon', async () => {
  const tx = hash(0xbeef);
  await db.ledgerEntry.create({
    data: {
      clubId: ctx.params.slug,
      userId: 'admin',
      amount: '1000000',
      asset: 'pUSD',
      safeAddress: addr(20),
      txHash: tx.replace('beef', 'BEEF'),
      type: 'DEPOSIT',
    },
  });
  const result = await post(tx);
  assert.equal((await result.json()).data.duplicate, true);
  assert.equal((await deposits(tx)).length, 0);
});

for (const [index, options, code] of [
  [32, { reverted: true }, 'DEPOSIT_REVERTED'],
  [33, { noTransfer: true }, 'INVALID_RECEIPT'],
  [34, { eventAmount: 1n }, 'INVALID_RECEIPT'],
]) {
  test('no credit for an unverified pUSD receipt ' + Object.keys(options)[0], async (t) => {
    const tx = hash(index);
    fakeTransfer(t, tx, options);
    const result = await post(tx);
    assert.equal(result.status, 422);
    assert.equal((await result.json()).error.code, code);
    assert.equal((await deposits(tx)).length, 0);
  });
}
