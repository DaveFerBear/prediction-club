import {
  ApiError,
  AssetType,
  OrderType,
  Side,
  type ClobClient,
  type OpenOrder,
  type OrderResponse,
} from '@polymarket/clob-client-v2';
import type { MemberOrder, RoundMember } from '../types/chainworker-db';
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

const noFillPattern =
  /^(?:no match|FOK_ORDER_NOT_FILLED_ERROR|order couldn't be fully filled\. FOK orders are fully filled or killed\.?)$/i;

type OrderClient = Pick<
  ClobClient,
  'updateBalanceAllowance' | 'createMarketOrder' | 'postOrder' | 'getOrder'
>;

export async function submitCtfBuy(
  client: OrderClient,
  input: {
    tokenId: string;
    targetOutcome: string;
    amount: number;
    negRisk: boolean;
    beforeSubmit: () => Promise<void>;
  }
): Promise<MemberOrder> {
  await assertWorkerCanBuy();
  let signedOrder;
  try {
    await client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL });
    signedOrder = await client.createMarketOrder(
      {
        tokenID: input.tokenId,
        side: Side.BUY,
        orderType: OrderType.FOK,
        amount: input.amount,
        // Give the SDK the round budget, including estimated V2 taker/builder fees.
        userUSDCBalance: input.amount,
      },
      { version: 2, negRisk: input.negRisk }
    );
  } catch (error) {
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

  // Persist the submission attempt first. Never re-sign or resubmit an ambiguous POST.
  await input.beforeSubmit();
  let response: OrderResponse;
  try {
    response = await client.postOrder(signedOrder, OrderType.FOK);
  } catch (error) {
    if (error instanceof ApiError && error.status === 400 && noFillPattern.test(error.message)) {
      throw new NoFillError();
    }
    throw new Error('CLOB order submission failed, verify exchange state before retry');
  }
  if (!response?.orderID && response?.success === false && noFillPattern.test(response.errorMsg)) {
    throw new NoFillError();
  }
  if (
    response?.success !== true ||
    response.errorMsg ||
    typeof response.orderID !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(response.orderID)
  ) {
    throw new Error('Missing valid CLOB order confirmation, verify exchange state before retry');
  }

  const orderId = response.orderID;
  let orderDetails: OpenOrder | undefined;
  try {
    const details = await client.getOrder(orderId);
    if (details?.id === orderId && details.asset_id === input.tokenId) orderDetails = details;
  } catch {
    // Enrichment is best effort. An accepted order ID must survive a failed read.
    console.warn(`[chainworker] Failed to fetch details for accepted order ${orderId}`);
  }
  return {
    orderId,
    orderStatus: orderDetails?.status ?? response.status ?? null,
    orderSide: orderDetails?.side ?? Side.BUY,
    orderPrice: orderDetails?.price ?? null,
    orderSize: orderDetails?.original_size ?? null,
    orderSizeMatched: orderDetails?.size_matched ?? null,
    orderType: orderDetails?.order_type ?? OrderType.FOK,
    orderOutcome: orderDetails?.outcome ?? input.targetOutcome,
    orderCreatedAt: orderDetails?.created_at ? new Date(orderDetails.created_at * 1000) : null,
    orderTxHashes: response.transactionsHashes ?? null,
    orderMakingAmount: response.makingAmount ?? null,
    orderTakingAmount: response.takingAmount ?? null,
  };
}
