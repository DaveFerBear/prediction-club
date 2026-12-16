import test from 'node:test';
import assert from 'node:assert/strict';

test('paused requests stop before a club, wallet, market or ledger lookup', async () => {
  // This deliberately incomplete request would fail any attempted lookup.
  const original = process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED;
  delete process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED;
  try {
    const { PredictionRoundController } = await import('../controllers/PredictionRoundController');
    await assert.rejects(
      PredictionRoundController.createPredictionRound({
        clubSlug: 'fixture',
        conditionId: '0x' + '01'.repeat(32),
        marketId: '1',
        marketSlug: 'fixture-market',
        targetOutcome: 'No',
        targetTokenId: '2',
        adminUserId: 'fixture-user',
        commitAmount: '1000000',
      }),
      { code: 'ORDERS_PAUSED' }
    );
  } finally {
    if (original !== undefined) process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED = original;
  }
});
