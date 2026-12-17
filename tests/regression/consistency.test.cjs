'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, worker, addr, ctx, round, request } = require('./fixtures.cjs');
const { toHex, multicall3Abi, encodeFunctionResult, decodeFunctionData } = require('viem');
const detail = require('@/app/api/clubs/[slug]/route');
const predictions = require('@/app/api/clubs/[slug]/predictions/route');
const balance = require('@/app/api/clubs/[slug]/balance/route');
const wallet = require('@/app/api/clubs/[slug]/wallet/route');
const home = require('@/app/api/home/route');
const clubs = require('@/app/api/clubs/public/route');
const { generateMetadata } = require('@/app/clubs/[slug]/layout');
const { buildExposureSeries } = require('@/lib/exposure');
const { awaitingApprovedPayout } = require('@/hooks/use-club-wallet');

async function read(route, club, suffix = '', viewer = null) {
  const response = await route.GET(request(viewer, 'GET', undefined, suffix), {
    params: { slug: club },
  });
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

test('legacy settlement is final for the worker, volume, returns, list filters and chart', async () => {
  const club = 'legacy';
  await db.club.create({ data: { id: club, slug: club, name: club, isPublic: true } });
  await round('bitcoin', 'SETTLED', { club, paid: '1108870' });
  await round('cancelled', 'CANCELLED', { club });
  await db.predictionRound.update({
    where: { id: 'bitcoin' },
    data: { status: 'RESOLVED', outcome: 'Yes' },
  });
  await db.predictionRound.update({
    where: { id: 'cancelled' },
    data: { settledAt: new Date() },
  });

  assert.equal((await worker.listRoundsToRedeem(25)).length, 0);
  const card = await read(detail, club);
  assert.equal(card.activeCommittedVolume, '0');
  assert.equal(card.predictionRounds.find((r) => r.id === 'bitcoin').status, 'SETTLED');
  assert.equal(card.predictionRounds.find((r) => r.id === 'cancelled').status, 'CANCELLED');
  assert.equal(card.performance.realizedPnl, '108870');
  assert.equal(card.performance.unrealizedPnl, '0');
  const list = (await read(clubs, club)).items.find((c) => c.id === club);
  assert.equal(list.activeCommittedVolume, '0');
  assert.deepEqual(list.performance, card.performance);
  assert.deepEqual(
    (await read(home, club)).clubs.find((c) => c.id === club).performance,
    card.performance
  );
  assert.match((await generateMetadata({ params: { slug: club } })).description, /\+10\.9%/);

  const paid = await read(predictions, club, '?status=SETTLED');
  assert.equal(paid.total, 1);
  assert.equal(paid.items[0].id, 'bitcoin');
  assert.equal(paid.items[0].status, 'SETTLED');
  assert.equal((await read(predictions, club, '?status=RESOLVED')).total, 0);
  const { history } = await read(balance, club);
  assert.equal(
    history.find((x) => x.predictionRoundId === 'bitcoin').predictionRound.status,
    'SETTLED'
  );
  assert.equal(buildExposureSeries(history, 1).at(-1).market, 0);
});

test('a partial reversal releases only the unfilled principal before final settlement', async () => {
  const club = 'partial';
  const day = (n) => new Date(new Date().setDate(new Date().getDate() - n));
  await db.club.create({ data: { id: club, slug: club, name: club, isPublic: true } });
  await round('shared', 'RESOLVED', { club, userIds: ['admin', 'member'], time: day(3) });
  await db.predictionRoundMember.update({
    where: { id: 'shared-member' },
    data: { orderStatus: 'RELEASED', commitAmount: '0', settledAt: day(2) },
  });
  await db.ledgerEntry.create({
    data: {
      clubId: club,
      userId: 'member',
      safeAddress: addr(21),
      predictionRoundId: 'shared',
      type: 'ADJUSTMENT',
      amount: '1000000',
      asset: 'pUSD',
      createdAt: day(2),
      metadata: { source: 'prediction-round-cancelled-reversal' },
    },
  });
  assert.equal((await read(detail, club)).activeCommittedVolume, '1000000');
  const {
    items: [prediction],
  } = await read(predictions, club);
  assert.equal(prediction._count.members, 1);
  assert.equal(prediction.totalCommit, '1000000');
  const exposure = async () =>
    buildExposureSeries((await read(balance, club)).history, 4).map((p) => p.market);
  assert.deepEqual(await exposure(), [2, 1, 1, 1]);
  await db.predictionRound.update({
    where: { id: 'shared' },
    data: { status: 'SETTLED', settledAt: day(1) },
  });
  assert.deepEqual(await exposure(), [2, 1, 0, 0]);
  assert.equal((await read(detail, club)).activeCommittedVolume, '0');
  const total = (await read(home, club)).clubs.find((c) => c.id === club);
  assert.equal(total.allTimeCommittedVolume, '1000000');
  assert.equal(total.performance.realizedPnl, '-1000000');
});

test('approval polling follows the approved member and round until the payout posts', async (t) => {
  const slug = ctx.params.slug;
  const { id } = await round('winner', 'RESOLVED');
  await round('other', 'RESOLVED');
  let pUsd = 0n;
  t.mock.method(global, 'fetch', async (_url, { body }) => {
    const { id, method, params } = JSON.parse(body);
    assert.equal(method, 'eth_call');
    const {
      args: [calls],
    } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data });
    const result = encodeFunctionResult({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      result: calls.map(({ callData }) => ({
        success: true,
        returnData: toHex(callData.startsWith('0x70a08231') ? pUsd : 1n, { size: 32 }),
      })),
    });
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const summary = async () => (await read(wallet, slug, '', 'admin')).wallet;
  const approved = await summary();
  assert.equal(approved.redemptionApproval, null);
  assert.equal(approved.pUsdBalance, '0');
  const approval = { roundId: id, walletId: approved.id };
  assert.equal(awaitingApprovedPayout(approved, approval, 'admin'), true);
  assert.equal(awaitingApprovedPayout(approved, approval, 'member'), false);
  assert.equal(
    awaitingApprovedPayout(approved, { ...approval, walletId: 'other' }, 'admin'),
    false
  );
  await db.predictionRound.update({
    where: { id },
    data: { settledAt: new Date(), status: 'SETTLED' },
  });
  pUsd = 1369862n;
  const paid = await summary();
  assert.deepEqual(paid.awaitingSettlementRoundIds, ['other']);
  assert.equal(paid.pUsdBalance, '1369862');
  assert.equal(awaitingApprovedPayout(paid, approval, 'admin'), false);
});
