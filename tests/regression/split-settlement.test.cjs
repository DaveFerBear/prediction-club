'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addr, db, entries, hash, round, worker } = require('./fixtures.cjs');

const split = { outcome: '50/50', split: true, resolvedAt: new Date('2026-02-16T23:58:00Z') };
const receipt = (n, payoutAmount = '1000000') => ({
  asset: 'pUSD',
  split: true,
  payoutAmount,
  redemptionTxHash: hash(n),
  redeemedAt: new Date(),
});
const current = (id) => db.predictionRound.findUniqueOrThrow({ where: { id } });
const member = async (id) => (await worker.getRoundMembers(id))[0];
const ordinaryAttempt = (n, amount) => ({ hash: hash(n), safe: addr(20), amount });
const attempt = (n, amount) => ({ ...ordinaryAttempt(n, amount), split: true });
const setPosition = (id, filledShares, redemptionAttempt) =>
  db.predictionRoundMember.update({
    where: { id: id + '-admin' },
    data: { filledShares, redemptionAttempt },
  });

for (const historical of [false, true]) {
  const save = historical ? worker.saveRepairRedemption : worker.saveRedemption;
  const mode = historical ? 'repair' : 'live';
  const options = { replaceExistingPayouts: historical };
  async function prepare(id, shares, checkpoint) {
    await round(id, historical ? 'SETTLED' : 'COMMITTED', {
      time: split.resolvedAt,
      asset: historical ? 'USDC.e' : 'pUSD',
    });
    if (!historical) await worker.markRoundResolved(id, split);
    await setPosition(id, shares, checkpoint);
    return current(id);
  }

  for (const [kind, shares, units, payout, pnl] of [
    ['legacy', null, '2000000', '1000000', '0'],
    ['confirmed', '1500001', '1500001', '750000', '-250000'],
  ]) {
    test(`${mode} split credits a ${kind} position once at its actual cash value`, async () => {
      const id = mode + '-' + kind;
      const n = (historical ? 100 : 200) + (shares ? 1 : 0);
      const r = await prepare(id, shares, attempt(n, units));
      const proof = receipt(n, payout);
      const before = await member(id);
      await save(before.id, proof);
      await assert.rejects(save(before.id, proof));
      const checkpoint = await member(id);
      assert.equal(checkpoint.redemptionAttempt, null);
      assert.equal(checkpoint.redeemedAmount, payout);
      assert.equal(checkpoint.filledShares, shares);
      assert.equal((await entries(id, 'PAYOUT')).length, historical ? 0 : 1);
      if (historical) {
        assert.equal(checkpoint.payoutAmount, '0');
        assert.equal(checkpoint.pnlAmount, '-1000000');
      }

      const close = (resolution, p) =>
        worker.settleRound(r, [checkpoint], [{ ...p, userId: 'admin' }], resolution, options);
      await assert.rejects(close({ ...split, split: false }, proof), /conflicts/);
      await assert.rejects(close({ ...split, outcome: 'Yes' }, proof), /conflicts/);
      await assert.rejects(close(split, { ...proof, split: undefined }), /conflicts/);
      await assert.rejects(close(split, { payoutAmount: '0', split: true }), /conflicts/);
      for (const outcome of historical ? [' 50/50 '] : [null, ' 50/50 ']) {
        await assert.rejects(
          worker.settleRound(
            { ...r, outcome },
            [checkpoint],
            [{ ...proof, userId: 'admin' }],
            split,
            options
          ),
          /conflicts/
        );
      }
      await close(split, proof);
      await assert.rejects(close(split, proof));
      const final = await current(id);
      assert.equal(final.status, 'SETTLED');
      assert.equal(final.outcome, '50/50');
      const paid = await member(id);
      assert.equal(paid.payoutAmount, payout);
      assert.equal(paid.pnlAmount, pnl);
      assert.equal(paid.redemptionError, null);
      if (historical) {
        assert.deepEqual(final.settledAt, r.settledAt);
        assert.deepEqual(paid.settledAt, before.settledAt);
      }
      const credits = await entries(id, 'PAYOUT');
      assert.equal(credits.length, 1);
      assert.equal(credits[0].txHash, hash(n));
      assert.equal(credits[0].amount, payout);
      assert.equal(credits[0].asset, 'pUSD');
    });
  }

  test(`${mode} split rejects wrong shares, full-value credits and conflicting checkpoints`, async () => {
    const id = mode + '-mismatch';
    const n = historical ? 300 : 400;
    const proof = receipt(n);
    const shares = '2000001';
    await prepare(id, shares, attempt(n, shares));
    const persist = (payment) => save(id + '-admin', payment);
    await assert.rejects(persist(receipt(n, shares)), /recorded position/);
    await assert.rejects(persist(receipt(n, '1000001')), /recorded position/);
    await assert.rejects(persist(receipt(n + 1)), /saved position/);
    await setPosition(id, shares, ordinaryAttempt(n, shares));
    await assert.rejects(persist(proof), /saved position/);
    // Both amounts would pay exactly 1 pUSD. The original share count must still agree.
    await setPosition(id, shares, attempt(n, '2000000'));
    await assert.rejects(persist(proof), /saved position/);
    await setPosition(id, null, attempt(n, '1999999'));
    await assert.rejects(persist(proof), /saved position/);
    assert.equal((await member(id)).redemptionTxHash, null);
    assert.equal((await entries(id, 'PAYOUT')).length, 0);
  });

  test(`${mode} ordinary winners still require the full confirmed share value`, async () => {
    const id = mode + '-winner';
    const n = historical ? 500 : 600;
    await prepare(id, '2000000', attempt(n, '2000000'));
    await db.predictionRound.update({ where: { id }, data: { outcome: 'Yes' } });
    await assert.rejects(save(id + '-admin', receipt(n)), /recorded position/);
    const ordinary = { ...receipt(n), split: undefined };
    await assert.rejects(save(id + '-admin', ordinary), /recorded position/);
    await assert.rejects(
      save(id + '-admin', { ...ordinary, payoutAmount: '2000000' }),
      /saved position/
    );
    await setPosition(id, '2000000', ordinaryAttempt(n, '2000000'));
    await save(id + '-admin', { ...ordinary, payoutAmount: '2000000' });
    assert.equal((await member(id)).redeemedAmount, '2000000');
  });
}
