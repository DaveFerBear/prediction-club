import { validHash } from './finalized-receipt';
import type { ClobClient } from '@polymarket/clob-client-v2';
import {
  POLYMARKET_CONTRACTS as contracts,
  v2OutcomeIndex,
} from '@prediction-club/shared/polymarket-contracts';
import {
  erc20Abi,
  erc1155Abi,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  zeroHash,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import type { PendingRound, RoundMember } from '../types/chainworker-db';

// CTFExchangeV2 and ExchangeV3 share OrderFilled. Never infer quantities or fees from
// the BUY limit price. One transaction may settle several members' orders.
const fills = parseAbi([
  'event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint8 side, uint256 tokenId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee, bytes32 builder, bytes32 metadata)',
]);

export function tradeIds(input: unknown): string[] {
  if (
    !Array.isArray(input) ||
    !input.every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id))
  ) {
    throw new Error('Invalid CLOB trade IDs');
  }
  return [...new Set<string>(input)];
}

// The CLOB returns decimal shares. Never round an inconsistent quantity into
// agreement with on-chain base units.
function shareUnits(value: string) {
  if (typeof value !== 'string' || !/^\d{1,78}(?:\.\d{1,6}0*)?$/.test(value))
    throw new Error('Invalid matched quantity');
  const [whole, decimal = ''] = value.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(decimal.slice(0, 6).padEnd(6, '0'));
}

export type TradeOutcome = { orderId: string; ids: string[] } & (
  | { status: 'failed' }
  | { status: 'confirmed'; cost: bigint; shares: bigint; hashes: Hex[]; price: string }
);

function positionCredit(receipt: TransactionReceipt, safe: Address, positionId: bigint) {
  const events = parseEventLogs({
    abi: erc1155Abi,
    eventName: ['TransferSingle', 'TransferBatch'],
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, contracts.positionManager)),
  });
  let credit = 0n;
  for (const event of events) {
    const { from, to } = event.args;
    const direction = BigInt(isAddressEqual(to, safe)) - BigInt(isAddressEqual(from, safe));
    if (!direction) continue;
    if (event.eventName === 'TransferSingle') {
      if (event.args.id === positionId) credit += direction * event.args.value;
    } else {
      const { ids, values } = event.args;
      if (ids.length !== values.length) throw new Error('Invalid PositionManager transfer');
      for (let i = 0; i < ids.length; i++) {
        if (ids[i] === positionId) credit += direction * values[i];
      }
    }
  }
  return credit;
}

function receiptAmounts(
  receipt: TransactionReceipt,
  safe: Address,
  orderId: string,
  tokenId: string,
  v2: boolean
) {
  const events = parseEventLogs({
    abi: fills,
    logs: receipt.logs.filter(
      (l) =>
        isAddressEqual(l.address, contracts.exchangeV3) ||
        isAddressEqual(l.address, contracts.exchange) ||
        isAddressEqual(l.address, contracts.negRiskExchange)
    ),
  });
  let shares = 0n;
  let cost = 0n;
  for (const { args, address } of events) {
    if (!isAddressEqual(args.maker, safe)) continue;
    if (
      isAddressEqual(address, contracts.exchangeV3) !== v2 ||
      args.orderHash !== orderId ||
      args.side !== 0 ||
      args.tokenId !== BigInt(tokenId) ||
      args.makerAmountFilled <= 0n ||
      args.takerAmountFilled <= 0n
    ) {
      throw new Error('Conflicting exchange fill for this Safe');
    }
    shares += args.takerAmountFilled;
    cost += args.makerAmountFilled + args.fee;
  }
  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: receipt.logs.filter((l) => isAddressEqual(l.address, contracts.pUsd)),
  });
  let debit = 0n;
  for (const { args } of transfers) {
    if (isAddressEqual(args.from, safe)) debit += args.value;
    if (isAddressEqual(args.to, safe)) debit -= args.value;
  }
  if (cost <= 0n || debit !== cost) throw new Error('Order fill and pUSD debit disagree');
  if (v2 && positionCredit(receipt, safe, BigInt(tokenId)) !== shares) {
    throw new Error('Order fill and PositionManager credit disagree');
  }
  return { shares, cost };
}

export async function reconcileBuy(
  client: Pick<ClobClient, 'getOrder' | 'getTrades'>,
  round: Pick<PendingRound, 'conditionId' | 'targetTokenId'>,
  member: Pick<RoundMember, 'orderId' | 'orderDigest' | 'orderTradeIds' | 'commitAmount'>,
  safe: Address,
  receiptFor: (hash: Hex, expected: TransactionReceipt['status']) => Promise<TransactionReceipt>
): Promise<TradeOutcome | null> {
  const id = (member.orderDigest ?? member.orderId)?.toLowerCase();
  // A submitted digest, its exact position ID and the finalized exchange
  // receipt identify the ledger even when a market disappears or buys stop.
  const v2 = v2OutcomeIndex(round.conditionId, round.targetTokenId) !== null;
  if (!validHash(id) || (member.orderId && member.orderId.toLowerCase() !== id)) {
    throw new Error('Unconfirmed submission, review before retrying');
  }
  const order = await client.getOrder(id);
  // A lookup can return HTTP 200 with JSON null after an interrupted POST.
  // Keep the digest and reservation, even when the trade feed is also empty.
  if (order == null)
    throw new Error('CLOB order lookup returned no record, holding for reconciliation');
  if (
    order.id?.toLowerCase() !== id ||
    order.side !== 'BUY' ||
    order.order_type !== 'FOK' ||
    order.maker_address?.toLowerCase() !== safe.toLowerCase() ||
    order.asset_id !== round.targetTokenId ||
    order.market?.toLowerCase() !== round.conditionId.toLowerCase()
  ) {
    throw new Error('CLOB order does not match this reservation');
  }
  const status = order.status.toUpperCase().replace(/^ORDER_STATUS_/, '');
  // The live order endpoint can omit associate_trades even for finalized
  // FOK fills. Find candidate IDs on the authenticated Safe/market feed.
  // A partial page cannot complete a fill: saved IDs, total matched shares,
  // individual trade details and finalized receipts must still all agree.
  let ids = tradeIds(order.associate_trades ?? []);
  if (!ids.length && status === 'MATCHED') {
    const trades = await client.getTrades({ maker_address: safe, market: round.conditionId }, true);
    ids = tradeIds(trades.filter((t) => t.taker_order_id?.toLowerCase() === id).map((t) => t.id));
  }
  if (member.orderTradeIds.some((saved) => !ids.includes(saved)))
    throw new Error('Missing previously reported trade');
  if (
    ['CANCELED', 'CANCELLED', 'REJECTED'].includes(status) &&
    Array.isArray(order.associate_trades) &&
    !ids.length &&
    /^0(?:\.0+)?$/.test(order.size_matched)
  ) {
    return { status: 'failed', orderId: id, ids };
  }
  if (
    status !== 'MATCHED' ||
    !ids.length ||
    !/^\d+(?:\.\d+)?$/.test(order.size_matched) ||
    !/[1-9]/.test(order.size_matched)
  )
    return null;

  const hashes = new Map<Hex, bigint>();
  let matched = 0n;
  const reverts = new Set<Hex>();
  for (const tradeId of ids) {
    const trades = await client.getTrades({ id: tradeId, maker_address: safe }, true);
    const trade = trades[0];
    if (
      trades.length !== 1 ||
      trade.id !== tradeId ||
      trade.taker_order_id?.toLowerCase() !== id ||
      trade.trader_side !== 'TAKER' ||
      trade.side !== 'BUY' ||
      trade.asset_id !== round.targetTokenId ||
      trade.market?.toLowerCase() !== round.conditionId.toLowerCase() ||
      trade.maker_address?.toLowerCase() !== safe.toLowerCase()
    ) {
      throw new Error('CLOB trade does not match the order');
    }
    const size = shareUnits(trade.size);
    if (size <= 0n) throw new Error('Empty matched trade');
    matched += size;
    const state = trade.status.toUpperCase().replace(/^TRADE_STATUS_/, '');
    const hash = trade.transaction_hash?.toLowerCase();
    if (state === 'FAILED') {
      if (!hash || hash === zeroHash) continue;
      if (!validHash(hash)) throw new Error('Malformed failed trade hash');
      reverts.add(hash);
      continue;
    }
    if (state !== 'CONFIRMED' || !validHash(hash)) return null;
    hashes.set(hash, (hashes.get(hash) ?? 0n) + size);
  }
  if (matched !== shareUnits(order.size_matched))
    throw new Error('Incomplete matched trade history');
  for (const hash of reverts) {
    const receipt = await receiptFor(hash, 'reverted');
    if (
      hashes.has(hash) ||
      receipt.status !== 'reverted' ||
      receipt.transactionHash.toLowerCase() !== hash ||
      receipt.logs.length
    )
      throw new Error('Conflicting failed trade receipt');
  }
  if (!hashes.size) return { status: 'failed', orderId: id, ids };

  let cost = 0n;
  let shares = 0n;
  for (const [hash, quantity] of hashes) {
    const receipt = await receiptFor(hash, 'success');
    if (receipt.status !== 'success' || receipt.transactionHash.toLowerCase() !== hash)
      throw new Error('Unexpected buy receipt');
    const amounts = receiptAmounts(receipt, safe, id, round.targetTokenId, v2);
    if (amounts.shares !== quantity)
      throw new Error('Receipt and confirmed trade quantities disagree');
    cost += amounts.cost;
    shares += amounts.shares;
  }
  if (cost > BigInt(member.commitAmount))
    throw new Error('Trade exceeded its reservation, review required');
  return {
    status: 'confirmed',
    orderId: id,
    ids,
    hashes: [...hashes.keys()],
    shares,
    cost,
    price: order.price,
  };
}
