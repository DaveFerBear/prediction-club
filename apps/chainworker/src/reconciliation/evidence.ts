import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  decodeEventLog,
  isAddress,
  isAddressEqual as same,
  parseAbi,
  toEventSelector,
  zeroAddress,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import { validHash } from '../controllers/finalized-receipt';

// Polygon V1 addresses from @polymarket/clob-client-v2 1.3.2, MATIC_CONTRACTS.
// Keep this audit independent of exchange clients, wallet keys and signers.
const legacyExchanges = [
  '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E',
  '0xC5d563A36AE78145C45a50134d48A1215220f80a',
] as const;
const exchanges = [contracts.exchange, contracts.negRiskExchange] as const;
const events = parseAbi([
  'event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint256 makerAssetId, uint256 takerAssetId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee)',
  'event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint8 side, uint256 tokenId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee, bytes32 builder, bytes32 metadata)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)',
  'event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)',
  'event PayoutRedemption(address indexed redeemer, address indexed collateralToken, bytes32 indexed parentCollectionId, bytes32 conditionId, uint256[] indexSets, uint256 payout)',
]);
export const buyExchanges: Address[] = [...legacyExchanges, ...exchanges];
export const buyTopics: Hex[] = [toEventSelector(events[0]), toEventSelector(events[1])];
const selectors = new Set(events.map((event) => toEventSelector(event)));
type Position = { safe: Address; tokenId: string; asset: string };

function movements(receipt: TransactionReceipt, { safe, tokenId, asset }: Position) {
  if (!isAddress(safe) || same(safe, zeroAddress) || !/^[1-9]\d{0,77}$/.test(tokenId))
    throw new Error('Invalid position identity');
  if (asset !== 'USDC.e' && asset !== 'pUSD') throw new Error('Unsupported collateral');
  if (receipt.status !== 'success' || !validHash(receipt.transactionHash))
    throw new Error('Missing successful receipt');
  const collateral = asset === 'pUSD' ? contracts.pUsd : contracts.usdcE;
  const token = BigInt(tokenId);
  let cash = 0n;
  let shares = 0n;
  let principal = 0n;
  let gross = 0n;
  let fee = 0n;
  let order: string | undefined;
  let venue: Address | undefined;
  const payers = new Set<string>();
  let operator: Address | undefined;
  let wrapper: Address | undefined;
  let spent = false;
  let acquired = false;
  for (const log of receipt.logs) {
    if (log.removed || log.transactionHash !== receipt.transactionHash)
      throw new Error('Inconsistent receipt logs');
    if (!log.topics[0] || !selectors.has(log.topics[0])) continue;
    const legacy = legacyExchanges.some((address) => same(address, log.address));
    const exchange = legacy || exchanges.some((address) => same(address, log.address));
    const ctf = same(log.address, contracts.ctf);
    const currency = same(log.address, contracts.usdcE) || same(log.address, contracts.pUsd);
    if (!ctf && !currency && !exchange) continue;
    // Decode individually so a malformed relevant log cannot silently disappear.
    const event = decodeEventLog({ abi: events, topics: log.topics, data: log.data });
    if (event.eventName === 'OrderFilled' && exchange) {
      const fill = event.args;
      if (!same(fill.maker, safe)) continue;
      const orderId = fill.orderHash.toLowerCase();
      const v1 = 'makerAssetId' in fill;
      if (
        legacy !== (asset === 'USDC.e') ||
        legacy !== v1 ||
        (v1
          ? fill.makerAssetId !== 0n || fill.takerAssetId !== token
          : fill.side !== 0 || fill.tokenId !== token) ||
        !validHash(orderId) ||
        (order && order !== orderId) ||
        (venue && !same(venue, log.address)) ||
        fill.makerAmountFilled <= 0n ||
        fill.takerAmountFilled <= 0n
      )
        throw new Error('Ambiguous exchange fill');
      order = orderId;
      venue = log.address;
      principal += fill.makerAmountFilled;
      gross += fill.takerAmountFilled;
      fee += fill.fee;
    } else if (event.eventName === 'Transfer' && currency) {
      const { from, to, value } = event.args;
      if (!value || (!same(from, safe) && !same(to, safe))) continue;
      if (!same(log.address, collateral) || same(from, to))
        throw new Error('Conflicting collateral transfer');
      if (same(from, safe)) {
        spent = true;
        cash -= value;
      } else {
        payers.add(from.toLowerCase());
        cash += value;
      }
    } else if (
      ctf &&
      (event.eventName === 'TransferSingle' || event.eventName === 'TransferBatch')
    ) {
      const { from, to, operator: caller } = event.args;
      if (!same(from, safe) && !same(to, safe)) continue;
      const ids = event.eventName === 'TransferSingle' ? [event.args.id] : event.args.ids;
      const values = event.eventName === 'TransferSingle' ? [event.args.value] : event.args.values;
      if (ids.length !== values.length) throw new Error('Malformed position batch');
      for (const [i, id] of ids.entries()) {
        if (!values[i]) continue;
        if (id !== token || same(from, to)) throw new Error('Mixed position transfers');
        if (same(to, safe)) {
          acquired = true;
          shares += values[i];
        } else {
          // Redemptions either burn directly or hand shares to one known adapter.
          if (
            (operator && !same(operator, caller)) ||
            (!same(to, zeroAddress) && !same(to, caller))
          )
            throw new Error('Conflicting position recipient');
          operator = caller;
          shares -= values[i];
        }
      }
    } else if (
      ctf &&
      event.eventName === 'PayoutRedemption' &&
      same(event.args.redeemer, contracts.negRiskAdapter)
    ) {
      // A legacy negative-risk redemption may pay USDC.e from the wrapped
      // collateral contract. Bind the payer to the CTF event in this receipt.
      wrapper = event.args.collateralToken;
    }
  }
  return {
    cash,
    shares,
    principal,
    gross,
    fee,
    order,
    venue,
    payers,
    operator,
    wrapper,
    spent,
    acquired,
  };
}

// The caller checks Polygon finality and uniqueness across the entire snapshot.
export function verifyBuy(
  receipts: TransactionReceipt[],
  expected: Position & { orderId: string | null }
) {
  const seen = new Set<string>();
  let order = expected.orderId?.toLowerCase();
  let venue: Address | undefined;
  let cost = 0n;
  let grossShares = 0n;
  let shares = 0n;
  if (!receipts.length || (expected.orderId !== null && !validHash(order)))
    throw new Error('Missing purchase evidence');
  for (const receipt of receipts) {
    const hash = receipt.transactionHash.toLowerCase();
    if (seen.has(hash)) throw new Error('Duplicate buy receipt');
    seen.add(hash);
    const tx = movements(receipt, expected);
    if (
      !tx.order ||
      !tx.venue ||
      (order && order !== tx.order) ||
      (venue && !same(venue, tx.venue))
    )
      throw new Error('Unmatched order or exchange');
    order = tx.order;
    venue = tx.venue;
    // V1 buy fees can be withheld from shares and partly refunded in the
    // same transaction. V2 charges collateral. Use wallet deltas in both.
    const legacy = expected.asset === 'USDC.e';
    if (
      -tx.cash !== tx.principal + (legacy ? 0n : tx.fee) ||
      tx.shares <= 0n ||
      tx.operator ||
      tx.shares > tx.gross ||
      tx.shares < tx.gross - (legacy ? tx.fee : 0n)
    )
      throw new Error('Fill and Safe transfers disagree');
    cost -= tx.cash;
    shares += tx.shares;
    grossShares += tx.gross;
  }
  if (!validHash(order)) throw new Error('Missing verified order ID');
  return { orderId: order, cost, shares, grossShares };
}

// Only a finalized equal split permits a half payout. Check the full share
// debit too, since adjacent share amounts can round down to the same credit.
export function verifyPayout(
  receipt: TransactionReceipt,
  expected: Position & { splitShares?: bigint }
) {
  const { cash, shares, order, operator, payers, wrapper, spent, acquired } = movements(
    receipt,
    expected
  );
  if (
    order ||
    !operator ||
    spent ||
    acquired ||
    cash <= 0n ||
    (expected.splitShares === undefined
      ? cash !== -shares
      : -shares !== expected.splitShares || cash !== expected.splitShares / 2n) ||
    payers.size !== 1
  )
    throw new Error('Unmatched payout and redeemed position');
  const paidBy = (address: Address) => payers.has(address.toLowerCase());
  const supported =
    expected.asset === 'pUSD'
      ? (same(operator, contracts.collateralAdapter) ||
          same(operator, contracts.negRiskCollateralAdapter)) &&
        (paidBy(operator) || paidBy(zeroAddress) || paidBy(contracts.onramp))
      : (same(operator, expected.safe) && paidBy(contracts.ctf)) ||
        (same(operator, contracts.negRiskAdapter) &&
          (paidBy(operator) || (wrapper && paidBy(wrapper))));
  if (!supported) throw new Error('Unrecognized redemption operator or payer');
  return cash;
}
