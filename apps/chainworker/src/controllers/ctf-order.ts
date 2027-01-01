import {
  ApiError,
  AssetType,
  OrderType,
  Side,
  type ClobClient,
  type OrderResponse,
} from '@polymarket/clob-client-v2';
import { zeroHash } from 'viem';
import type { MemberOrder, RoundMember } from '../types/chainworker-db';
import { tradeIds } from './ctf-fill';
import { assertCtfOutcome, collateralSpenders, type CtfMarket } from './ctf-market';
import { validHash } from './finalized-receipt';
import { assertWorkerCanBuy } from './order-eligibility';

export class NoFillError extends Error {
  constructor() {
    super('No match for fill-or-kill buy');
  }
}

export class ClosedMarketError extends Error {
  constructor() {
    super('Market closed before submission');
  }
}

export class BelowMinimumBuyError extends Error {
  constructor() {
    super('Market BUY below 1 pUSD after fees and rounding');
  }
}

// The database rechecks outstanding orders inside the reversal transaction.
// A definitive no-fill is the only safe reversal after an attempted POST.
export function cancellationReason(
  error: unknown,
  members: Pick<RoundMember, 'orderId' | 'orderStatus'>[],
  submitted: boolean
) {
  if (members.some((m) => m.orderId !== null || m.orderStatus !== null)) return null;
  if (error instanceof NoFillError) return 'No fillable liquidity for this order';
  if (!submitted && (error instanceof BelowMinimumBuyError || error instanceof ClosedMarketError))
    return error.message;
  return null;
}

// Only documented, pre-match validation failures are definitive. A timeout,
// duplicate, malformed reply or unknown status must retain the hold.
const rejected =
  /^(?:Invalid order payload|not enough balance \/ allowance(?:: the allowance is not enough -> spender: [^\r\n]+, missing approvals: [^\r\n]+)?|the order (?:owner|signer address) has to be the (?:owner|address) of the API KEY)$/i;
const noFillPattern =
  /^(?:no match|FOK_ORDER_NOT_FILLED_ERROR|order couldn't be fully filled\. FOK orders are fully filled or killed\.?)$/i;

// These labels are for operators only. Never expose the SDK's payload, headers
// or error message, and never use a diagnostic match to release a reservation.
function submissionFailure(error: unknown) {
  if (!(error instanceof ApiError)) {
    if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
      return 'timeout or abort';
    return 'transport or client error';
  }
  const status = Number.isInteger(error.status) ? `HTTP ${error.status}` : 'unknown HTTP status';
  const labels: [RegExp, string][] = [
    [/^not enough balance \/ allowance/i, 'balance or allowance'],
    [/^account is not registered/i, 'account not indexed'],
    [/^order .*duplicated|^duplicate order/i, 'duplicate'],
    [/lower than the minimum|minimum order|minimum marketable/i, 'order minimum'],
    [/tick size|invalid amounts/i, 'price or quantity precision'],
    [/signature|unauthorized/i, 'authentication or signature'],
    [/^order timed out/i, 'exchange timeout'],
    [/^Invalid CLOB response$/, 'invalid response'],
    [noFillPattern, 'unverified no-fill response'],
  ];
  const label = labels.find(([pattern]) => pattern.test(error.message))?.[1];
  return label ? `${status}, ${label}` : status;
}

// An SDK error may still include a successful order ID, trade or debit.
// Require the documented rejection shape, including empty execution fields.
function definiteRejection(message: string, payload: unknown) {
  if (typeof message !== 'string' || !(noFillPattern.test(message) || rejected.test(message)))
    return false;
  if (payload === undefined) return true;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return Object.entries(payload).every(([key, value]) => {
    switch (key) {
      case 'success':
        return value === false;
      case 'error':
      case 'errorMsg':
        return value === message;
      case 'status':
        return value === 400 || value === '' || value === 'rejected' || value === 'unmatched';
      case 'orderID':
        return value === '';
      case 'tradeIDs':
      case 'transactionsHashes':
        return Array.isArray(value) && value.length === 0;
      case 'makingAmount':
      case 'takingAmount':
        return value === '' || (typeof value === 'string' && /^0(?:\.0+)?$/.test(value));
      default:
        return false;
    }
  });
}

type OrderClient = Pick<ClobClient, 'updateBalanceAllowance' | 'createMarketOrder' | 'postOrder'> &
  Partial<
    Pick<
      ClobClient,
      'getBalanceAllowance' | 'getClobMarketInfo' | 'builderConfig' | 'builderFeeRates'
    >
  >;

export const scheduledPrincipal = 1_000_000n;
const scheduledBudget = 1_100_000n;

class ScheduledOrderError extends Error {}

export function assertBuyScope(
  market: CtfMarket,
  budget: bigint,
  scheduled?: boolean,
  expectedProtocol?: CtfMarket['protocol']
) {
  if ((scheduled || expectedProtocol !== undefined) && market.protocol !== expectedProtocol) {
    throw new ScheduledOrderError('Scheduled market protocol does not match the CLOB');
  }
  if (
    market.protocol === 'v2' &&
    (scheduled !== true || process.env.AGENT_PROTOCOL_V2 !== 'true')
  ) {
    throw new ScheduledOrderError('Protocol V2 BUY is disabled for this order');
  }
  if (scheduled && budget !== scheduledBudget) {
    throw new ScheduledOrderError('Expected a 1.10 pUSD scheduled reservation including fees');
  }
}

// An update acknowledgment can precede the CLOB indexing a new Safe's top-up.
// Fail before signing or claiming so the next poll can safely check again.
async function checkScheduledFunding(client: OrderClient, market: CtfMarket, tokenId: string) {
  if (market.protocol === 'v2') {
    // SDK 1.3.2 passes through the new asset type but its enum predates V2.
    await client.updateBalanceAllowance({
      asset_type: 'CONDITIONAL-V2' as AssetType,
      token_id: tokenId,
    });
  }
  const cached = await client.getBalanceAllowance?.({ asset_type: AssetType.COLLATERAL });
  const sufficient = (value: unknown) =>
    typeof value === 'string' && /^\d{1,78}$/.test(value) && BigInt(value) >= scheduledBudget;
  if (!sufficient(cached?.balance)) throw new ScheduledOrderError('Waiting for CLOB pUSD balance');
  for (const spender of collateralSpenders(market)) {
    const entries = Object.entries(cached?.allowances ?? {}).filter(
      ([address]) => address.toLowerCase() === spender.toLowerCase()
    );
    if (entries.length !== 1 || !sufficient(entries[0][1]))
      throw new ScheduledOrderError('Waiting for CLOB pUSD allowance');
  }
}

async function checkScheduledQuote(client: OrderClient, market: CtfMarket) {
  // Prime the same SDK fee/tick cache used by createMarketOrder. Do not
  // accept a missing fee schedule unless both endpoints agree it is free.
  const info = await client.getClobMarketInfo?.(market.conditionId);
  if (
    !info ||
    !('v' in info) ||
    info.v !== market.protocol ||
    info.c?.toLowerCase() !== market.conditionId.toLowerCase() ||
    (info.nr ?? false) !== market.negRisk ||
    info.ao !== true ||
    info.t?.length !== 2 ||
    !market.tokens.every(
      (token, i) => info.t[i]?.t === token.tokenId && info.t[i].o === token.outcome
    )
  ) {
    throw new ScheduledOrderError('CLOB quote does not match the scheduled market');
  }
  const { fd, tbf } = info;
  if (fd == null && (tbf == null || tbf === 0) && market.takerBaseFee === 0) return;
  // With exponent one, fee = principal * rate * (1 - price). The bound
  // still holds if the FOK fills at a better price or across multiple asks.
  if (
    typeof tbf !== 'number' ||
    tbf <= 0 ||
    tbf !== market.takerBaseFee ||
    fd?.e !== 1 ||
    fd.to !== true ||
    typeof fd.r !== 'number' ||
    !Number.isFinite(fd.r) ||
    fd.r <= 0 ||
    fd.r > 0.05
  ) {
    throw new ScheduledOrderError('Unknown or excessive scheduled taker fee');
  }
}

function checkBuilderFee(client: OrderClient) {
  const code = client.builderConfig?.builderCode;
  if (!code || code === zeroHash) return;
  // The SDK populates this cache while pricing a market order. At most
  // 5% market + 1% builder on 1 pUSD leaves 4 cents of rounding headroom.
  const rate = client.builderFeeRates?.[code]?.taker;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 0.01)
    throw new ScheduledOrderError('Unknown or excessive scheduled builder fee');
}

export async function submitCtfBuy(
  client: OrderClient,
  input: {
    tokenId: string;
    targetOutcome: string;
    amount: number;
    negRisk: boolean;
    scheduledMarket?: CtfMarket;
    beforeSubmit: () => Promise<void>;
  }
): Promise<MemberOrder> {
  const market = input.scheduledMarket;
  const v2 = market?.protocol === 'v2';
  if (market) {
    assertCtfOutcome(market.tokens, input.tokenId, input.targetOutcome);
    if (
      (v2 && process.env.AGENT_PROTOCOL_V2 !== 'true') ||
      input.amount !== Number(scheduledBudget) / 1_000_000 ||
      market.negRisk !== input.negRisk ||
      !market.acceptingOrders ||
      market.closed ||
      market.tokens.some((token) => token.winner)
    )
      throw new ScheduledOrderError('Invalid scheduled market state');
  }
  await assertWorkerCanBuy();
  let signedOrder;
  try {
    await client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL });
    if (market) {
      await checkScheduledFunding(client, market, input.tokenId);
      await checkScheduledQuote(client, market);
    }
    signedOrder = await client.createMarketOrder(
      {
        ...(v2 ? { positionID: input.tokenId } : { tokenID: input.tokenId }),
        side: Side.BUY,
        orderType: OrderType.FOK,
        amount: market ? Number(scheduledPrincipal) / 1_000_000 : input.amount,
        // Give the SDK the round budget, including estimated V2 taker/builder fees.
        userUSDCBalance: input.amount,
      },
      v2 ? { version: 3 } : { version: 2, negRisk: input.negRisk }
    );
    if (market) checkBuilderFee(client);
  } catch (error) {
    if (error instanceof BelowMinimumBuyError || error instanceof ScheduledOrderError) throw error;
    // The SDK's price calculator throws exactly "no match" on an empty/thin book.
    if (error instanceof Error && !(error instanceof ApiError) && error.message === 'no match') {
      throw new NoFillError();
    }
    throw new Error(
      error instanceof ApiError
        ? `CLOB order preparation failed (HTTP ${error.status ?? 'unknown'})`
        : 'Failed to prepare or sign CLOB order'
    );
  }

  // The SDK subtracts fees from the budget and rounds down. Check the signed
  // collateral amount in base units without increasing the member's stake.
  if (typeof signedOrder?.makerAmount !== 'string' || !/^\d+$/.test(signedOrder.makerAmount)) {
    throw new Error('Missing or invalid signed BUY amount');
  }
  if (BigInt(signedOrder.makerAmount) < 1_000_000n) throw new BelowMinimumBuyError();
  if (market && BigInt(signedOrder.makerAmount) !== scheduledPrincipal)
    throw new ScheduledOrderError('Unexpected signed principal for scheduled BUY');

  if (BigInt(signedOrder.makerAmount) > BigInt(Math.round(input.amount * 1_000_000))) {
    throw new Error('Signed order exceeded the stake budget');
  }

  // Persist the submission attempt first. Never re-sign or resubmit an ambiguous POST.
  await input.beforeSubmit();
  let response: OrderResponse;
  try {
    response = await client.postOrder(signedOrder, OrderType.FOK);
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.status === 400 &&
      definiteRejection(error.message, error.data)
    ) {
      throw new NoFillError();
    }
    throw new Error(
      `CLOB order submission uncertain (${submissionFailure(error)}), verify exchange state before retry`
    );
  }
  if (response?.success === false && definiteRejection(response.errorMsg, response)) {
    throw new NoFillError();
  }
  if (response?.success !== true || response.errorMsg || !validHash(response.orderID)) {
    throw new Error('Missing valid CLOB order confirmation, verify exchange state before retry');
  }

  // Capture the POST immediately. Authenticated exchange reads and receipt
  // verification happen separately, so failed enrichment never loses the ID.
  return {
    orderId: response.orderID.toLowerCase(),
    orderStatus: response.status?.toLowerCase() === 'matched' ? 'matched' : 'delayed',
    orderSide: Side.BUY,
    orderType: OrderType.FOK,
    orderOutcome: input.targetOutcome,
    orderTradeIds: tradeIds(response.tradeIDs ?? []),
    orderMakingAmount: response.makingAmount ?? null,
    orderTakingAmount: response.takingAmount ?? null,
  };
}
