import { adjustBuyAmountForFees } from '@polymarket/clob-client-v2';
import { v2OutcomeIndex } from '@prediction-club/shared/polymarket-contracts';
import { z } from 'zod';
import { LedgerError } from '@/controllers/LedgerController';
import type { MarketProtocol } from '@/controllers/GammaController';
import { scheduledBudget } from './agent-orders';
import { POLYMARKET_CLOB_URL } from './polymarket';

const fees = z.object({
  c: z.string(),
  t: z.array(z.object({ t: z.string(), o: z.string().optional() })).length(2),
  v: z.string().optional(),
  ao: z.boolean().optional(),
  tbf: z.number().optional(),
  fd: z
    .object({
      r: z.number().min(0).max(1).optional(),
      e: z.number().min(0).optional(),
      to: z.boolean().optional(),
    })
    .nullish(),
});
const book = z.object({
  version: z.string().optional(),
  asset_id: z.string(),
  market: z.string(),
  asks: z.array(
    z.object({
      price: z.coerce.number().positive().lt(1),
      size: z.coerce.number().positive().finite(),
    })
  ),
});

const freeMarket = z.object({
  condition_id: z.string(),
  version: z.string(),
  active: z.literal(true),
  accepting_orders: z.literal(true),
  closed: z.literal(false),
  taker_base_fee: z.literal(0),
});

async function publicQuote(path: string) {
  const res = await fetch(POLYMARKET_CLOB_URL + path, {
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error('CLOB quote unavailable');
  return res.json() as Promise<unknown>;
}

async function builderFee() {
  const code = process.env.POLYMARKET_BUILDER_CODE?.trim();
  if (!code || /^0x0{64}$/.test(code)) return 0;
  if (!/^0x[0-9a-f]{64}$/i.test(code)) throw new Error('Invalid builder code');
  const quote = await publicQuote('/fees/builder-fees/' + code);
  return (
    z.object({ builder_taker_fee_rate_bps: z.number().min(0).max(100) }).parse(quote)
      .builder_taker_fee_rate_bps / 10000
  );
}

export function assertBuyAmount(commitAmount: string) {
  const micros = Number(commitAmount);
  if (
    typeof commitAmount !== 'string' ||
    !/^\d{1,16}$/.test(commitAmount) ||
    !Number.isSafeInteger(micros) ||
    micros < 1_000_000
  )
    throw new LedgerError('INVALID_COMMIT', 'Enter a valid budget of at least 1 pUSD.');
  return micros;
}

async function readAsks(conditionId: string, assetId: string, protocol: MarketProtocol) {
  const quote = book.parse(await publicQuote('/book?token_id=' + assetId));
  // Legacy CTF books can omit version. V2 books must explicitly identify it.
  if (
    (quote.version ?? 'v1') !== protocol ||
    quote.asset_id !== assetId ||
    quote.market.toLowerCase() !== conditionId.toLowerCase()
  )
    throw new Error('CLOB book mismatch');
  return quote.asks.reverse();
}

// The scheduled worker buys exactly 1 pUSD, reserving the remaining 0.10 for
// fees. Check both sides before asking the model and the chosen side again
// before creating a round. A null price means there is no fillable ask.
export async function scheduledBuyPrices(
  protocol: MarketProtocol,
  conditionId: string,
  targets: { targetTokenId: string; targetOutcome: string }[]
) {
  if (
    !/^0x[0-9a-f]{64}$/i.test(conditionId) ||
    (protocol === 'v2' && !/^0x0[12]/i.test(conditionId)) ||
    targets.some((t) => !/^\d{1,78}$/.test(t.targetTokenId))
  )
    throw new LedgerError('UNSUPPORTED_MARKET', 'Invalid scheduled market or outcome.');
  try {
    const [market, builder] = await Promise.all([
      publicQuote('/clob-markets/' + conditionId).then((value) => fees.parse(value)),
      builderFee(),
    ]);
    if (
      market.v !== protocol ||
      market.c.toLowerCase() !== conditionId.toLowerCase() ||
      market.ao !== true ||
      (protocol === 'v2' &&
        market.t.some((token, i) => v2OutcomeIndex(conditionId, token.t) !== i)) ||
      targets.some(
        ({ targetTokenId, targetOutcome }) =>
          !market.t.some((token) => token.t === targetTokenId && token.o === targetOutcome)
      )
    )
      throw new Error('CLOB market mismatch');

    if (market.fd) {
      const { r, e, to } = market.fd;
      if (r === undefined || r > 0.05 || e !== 1 || to !== true || builder > 0.01)
        throw new Error('Unsupported scheduled trading fees');
    } else {
      const free = freeMarket.parse(await publicQuote('/markets/' + conditionId));
      if (
        market.tbf ||
        free.version !== protocol ||
        free.condition_id.toLowerCase() !== conditionId.toLowerCase()
      )
        throw new Error('Unverified zero fee market');
    }

    return await Promise.all(
      targets.map(async ({ targetTokenId }) => {
        const asks = await readAsks(conditionId, targetTokenId, protocol);
        let liquidity = 0;
        for (const { price, size } of asks) {
          liquidity += price * size;
          if (liquidity >= 1) return price;
        }
        return null;
      })
    );
  } catch {
    throw new LedgerError('FEE_QUOTE_UNAVAILABLE', 'Could not verify the scheduled order quote.');
  }
}

// Match the pinned SDK's FOK ask traversal and fee adjustment without passing a
// wallet, credentials, or signer. The worker must still check the signed amount.
export async function assertBuyBudget(
  input: {
    conditionId: string;
    targetTokenId: string;
    targetOutcome?: string;
    commitAmount: string;
  },
  scheduledProtocol?: MarketProtocol
) {
  const { conditionId, targetTokenId, commitAmount } = input;
  const micros = assertBuyAmount(commitAmount);
  if (!/^0x[0-9a-f]{64}$/i.test(conditionId) || !/^\d{1,78}$/.test(targetTokenId))
    throw new LedgerError('UNSUPPORTED_MARKET', 'Select a valid market and outcome.');
  if (scheduledProtocol) {
    if (commitAmount !== scheduledBudget || !input.targetOutcome)
      throw new LedgerError('AGENT_SCOPE', 'Scheduled amount or outcome mismatch.');
    const [price] = await scheduledBuyPrices(scheduledProtocol, conditionId, [
      { targetTokenId, targetOutcome: input.targetOutcome },
    ]);
    if (!price)
      throw new LedgerError('INSUFFICIENT_LIQUIDITY', 'No fillable quote for this amount.');
    return;
  }
  const amount = micros / 1_000_000;
  try {
    const [market, builder] = await Promise.all([
      publicQuote('/clob-markets/' + conditionId).then((value) => fees.parse(value)),
      builderFee(),
    ]);
    if (
      (market.v ?? 'v1') !== 'v1' ||
      market.c.toLowerCase() !== conditionId.toLowerCase() ||
      !market.t.some((token) => token.t === targetTokenId)
    )
      throw new Error('CLOB fee quote mismatch');
    const rate = market.fd?.r ?? 0;
    const exponent = market.fd?.e ?? 0;
    if (rate === 0 && builder === 0) return;

    const asks = await readAsks(conditionId, targetTokenId, 'v1');
    let liquidity = 0;
    for (const { price, size } of asks) {
      liquidity += price * size;
      if (liquidity < amount) continue;
      const net = adjustBuyAmountForFees(amount, price, amount, rate, exponent, builder);
      if (net >= 1) return; // The SDK rounds the maker amount down to whole cents.
      if (!(net > 0)) throw new Error('Invalid fee quote');
      const minimum = (Math.ceil((100 * amount) / net) / 100).toFixed(2);
      throw new LedgerError(
        'BELOW_MINIMUM_AFTER_FEES',
        `At the current price, allow at least ${minimum} pUSD per member to cover fees and a 1 pUSD order.`
      );
    }
    throw new LedgerError('INSUFFICIENT_LIQUIDITY', 'No fillable quote for this amount.');
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError(
      'FEE_QUOTE_UNAVAILABLE',
      'Could not verify trading fees. Try again later.'
    );
  }
}
