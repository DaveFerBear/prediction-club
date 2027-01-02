import {
  formatUnits,
  isAddress,
  zeroAddress,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import { validHash } from '../controllers/finalized-receipt';
import { verifyBuy, verifyPayout } from './evidence';

type Entry = {
  kind: 'COMMIT' | 'PAYOUT' | 'ADJUSTMENT';
  asset: string;
  amount: string;
  safe: string;
  tx: string | null;
};

export type Position = {
  club: string;
  round: string | null;
  ref: string | null;
  orphan: boolean;
  status: string | null;
  stake: string | null;
  closed: boolean;
  condition: string | null;
  token: string | null;
  cost: string | null;
  payout: string | null;
  pnl: string | null;
  redeemed: string | null;
  orderId: string | null;
  orderStatus: string | null;
  matched: string | null;
  taking: string | null;
  timeMs: string | null;
  buyHashes: unknown;
  payoutHash: string | null;
  entries: Entry[];
};

export type ChainReader = {
  receipt: (hash: Hex) => Promise<TransactionReceipt>;
  outcome: (condition: string, token: string) => Promise<'win' | 'loss' | 'split'>;
  findFills: (orderId: Hex, orderTimeMs: number) => Promise<Hex[]>;
};

const money = (value: bigint) => formatUnits(value, 6);
const integer = (value: unknown): value is string =>
  typeof value === 'string' && /^-?\d{1,78}$/.test(value);
const supported = (value: string) => value === 'pUSD' || value === 'USDC.e';

function hashes(value: unknown): Hex[] | null {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every(validHash)) return null;
  const unique = new Set(value.map((v) => v.toLowerCase() as Hex));
  return [...unique];
}

// Historic APIs used decimal shares and sometimes integer base units. Only
// accept amounts that agree exactly with the independently decoded receipt.
function agrees(raw: string, units: bigint) {
  if (!/^\d{1,78}(?:\.\d{1,6}0*)?$/.test(raw)) return false;
  const [whole, fraction = ''] = raw.split('.');
  return (
    BigInt(whole) * 1_000_000n + BigInt(fraction.slice(0, 6).padEnd(6, '0')) === units ||
    (!raw.includes('.') && BigInt(raw) === units)
  );
}

function normalize(input: unknown): Position {
  const p = input as Position;
  const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
  if (
    !p ||
    typeof p.club !== 'string' ||
    !p.club ||
    typeof p.orphan !== 'boolean' ||
    typeof p.closed !== 'boolean' ||
    (p.ref !== null && !digest(p.ref)) ||
    (p.round !== null && !digest(p.round)) ||
    [
      p.condition,
      p.token,
      p.orderId,
      p.orderStatus,
      p.matched,
      p.taking,
      p.timeMs,
      p.payoutHash,
    ].some((v) => v !== null && typeof v !== 'string') ||
    !Array.isArray(p.entries) ||
    p.entries.some(
      (e) =>
        !e ||
        !integer(e.amount) ||
        !['COMMIT', 'PAYOUT', 'ADJUSTMENT'].includes(e.kind) ||
        typeof e.safe !== 'string' ||
        typeof e.asset !== 'string' ||
        !(e.tx === null || typeof e.tx === 'string')
    )
  )
    throw new Error('Invalid ledger snapshot. No results produced.');
  if (p.orphan) {
    if (!p.ref || !p.entries.length || p.closed || p.status !== null)
      throw new Error('Invalid ledger snapshot. No results produced.');
    return p;
  }
  if (p.round === null && p.ref === null && !p.entries.length) return p;
  if (
    !p.round ||
    !integer(p.stake) ||
    !['PENDING', 'COMMITTED', 'RESOLVED', 'SETTLED', 'CANCELLED'].includes(p.status ?? '') ||
    (p.ref !== null &&
      (!integer(p.cost) ||
        !integer(p.payout) ||
        !integer(p.pnl) ||
        !integer(p.redeemed) ||
        typeof p.closed !== 'boolean'))
  )
    throw new Error('Invalid round snapshot. No results produced.');
  return p;
}

function groupBy<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k) ?? [];
    group.push(item);
    groups.set(k, group);
  }
  return groups;
}

function addCount(map: Map<string, number>, key: string) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function inspect(p: Position) {
  const commits = p.entries.filter((e) => e.kind === 'COMMIT');
  const credits = p.entries.filter((e) => e.kind === 'PAYOUT');
  const safe = commits.length === 1 ? commits[0].safe.toLowerCase() : null;
  const buyAsset = commits[0]?.asset;
  const payoutAsset = credits[0]?.asset;
  const payoutHashes = [
    ...new Set(
      [p.payoutHash, ...credits.map((e) => e.tx)]
        .filter((v): v is string => v !== null)
        .map((v) => v.toLowerCase())
    ),
  ];
  const debit = -p.entries
    .filter((e) => e.kind !== 'PAYOUT')
    .reduce((sum, e) => sum + BigInt(e.amount), 0n);
  const credit = credits.reduce((sum, e) => sum + BigInt(e.amount), 0n);
  const cost = BigInt(p.cost ?? 0),
    payout = BigInt(p.payout ?? 0);
  const recorded = payout - cost;
  const issues: string[] = [];
  if (commits.length !== 1 || BigInt(commits[0].amount) >= 0n) issues.push('invalid_commit');
  if (
    !safe ||
    !isAddress(safe) ||
    safe === zeroAddress ||
    p.entries.some((e) => e.safe.toLowerCase() !== safe)
  )
    issues.push('wallet_mismatch');
  if (
    p.entries.some((e) => !supported(e.asset) || (e.kind === 'ADJUSTMENT' && e.asset !== buyAsset))
  )
    issues.push('unknown_collateral');
  if (debit !== cost) issues.push('cost_vs_ledger');
  if (credit !== payout) issues.push('payout_vs_ledger');
  if (credits.length > 1) issues.push('multiple_payout_entries');
  if (p.closed && BigInt(p.pnl ?? 0) !== recorded) issues.push('stored_pnl');
  if (p.closed && BigInt(p.redeemed ?? 0) !== payout) issues.push('redeemed_vs_payout');
  return {
    p,
    safe,
    buyAsset,
    payoutAsset,
    payoutHashes,
    recorded,
    cost,
    payout,
    ledger: credit - debit,
    buyRefs: hashes(p.buyHashes),
    order: p.orderId?.toLowerCase(),
    issues,
  };
}

type Item = ReturnType<typeof inspect>;
type Checked = Item & {
  actualCost?: bigint;
  actualPayout?: bigint;
  shares?: bigint;
  lastBuyBlock?: bigint;
};
type Verifiers = { buy: typeof verifyBuy; payout: typeof verifyPayout };

async function checkBuy(item: Checked, chain: ChainReader, verifiers: Verifiers) {
  const { p, safe, issues, buyAsset } = item;
  if (
    issues.includes('invalid_commit') ||
    issues.includes('wallet_mismatch') ||
    issues.includes('unknown_collateral') ||
    !safe ||
    !p.token ||
    !p.condition
  )
    return;
  if (p.orderId !== null && !validHash(p.orderId)) return issues.push('invalid_order_id');
  let refs = item.buyRefs;
  if (!refs) return issues.push('invalid_buy_reference');
  if (!refs.length && p.orderId && Number(p.timeMs) > 0) {
    try {
      refs = item.buyRefs = await chain.findFills(p.orderId, Number(p.timeMs));
    } catch {
      return issues.push('fill_lookup_unavailable');
    }
  }
  if (!refs.length) return issues.push('missing_buy_reference');
  const receipts: TransactionReceipt[] = [];
  try {
    for (const hash of refs) receipts.push(await chain.receipt(hash));
  } catch {
    return issues.push('buy_receipt_unavailable');
  }
  let fill;
  try {
    fill = verifiers.buy(receipts, {
      safe: safe as Address,
      asset: buyAsset,
      tokenId: p.token,
      orderId: p.orderId,
    });
  } catch {
    return issues.push('unverified_buy');
  }
  item.order = fill.orderId;
  const quantities = [p.matched, p.taking].filter((v): v is string => v !== null);
  if (
    !quantities.length ||
    quantities.some((v) => !agrees(v, fill.grossShares) && !agrees(v, fill.shares))
  )
    return issues.push('incomplete_fill_evidence');
  item.actualCost = fill.cost;
  item.shares = fill.shares;
  item.lastBuyBlock = receipts.reduce(
    (latest, receipt) => (receipt.blockNumber > latest ? receipt.blockNumber : latest),
    0n
  );
  if (item.cost !== fill.cost) issues.push('cost_vs_chain');
}

async function checkSettlement(
  item: Checked,
  chain: ChainReader,
  duplicates: Set<string>,
  verifiers: Verifiers
) {
  const { p, safe, issues, payoutAsset, payoutHashes, shares } = item;
  if (
    !safe ||
    !p.token ||
    !p.condition ||
    !validHash(p.condition) ||
    !/^\d{1,78}$/.test(p.token) ||
    issues.includes('wallet_mismatch') ||
    issues.includes('invalid_commit')
  )
    return issues.push('missing_position_identity');
  let result;
  try {
    result = await chain.outcome(p.condition, p.token);
  } catch {
    return issues.push('outcome_unverified');
  }
  if (result === 'loss') {
    if (payoutHashes.length) return issues.push('loss_with_receipt');
    item.actualPayout = 0n;
  } else {
    if (result !== 'win' && result !== 'split') return issues.push('outcome_unverified');
    if (!payoutHashes.length)
      return issues.push(result === 'split' ? 'split_without_receipt' : 'win_without_receipt');
    const hash = payoutHashes[0];
    if (payoutHashes.length !== 1 || !validHash(hash))
      return issues.push('conflicting_payout_reference');
    if (duplicates.has(hash)) return issues.push('reused_payout_receipt');
    if (duplicates.has(safe + '/' + p.token)) return issues.push('overlapping_claim');
    if (shares === undefined) return issues.push('unallocated_payout');
    let receipt;
    try {
      receipt = await chain.receipt(hash);
    } catch {
      return issues.push('payout_receipt_unavailable');
    }
    if (item.lastBuyBlock === undefined || receipt.blockNumber <= item.lastBuyBlock)
      return issues.push('payout_not_after_buy');
    const candidates = payoutAsset ? [payoutAsset] : ['pUSD', 'USDC.e'];
    const amounts: bigint[] = [];
    for (const asset of candidates) {
      try {
        amounts.push(
          verifiers.payout(receipt, {
            safe: safe as Address,
            tokenId: p.token,
            asset,
            splitShares: result === 'split' ? shares : undefined,
          })
        );
      } catch {
        /* No credit without matching transfers in one supported asset. */
      }
    }
    if (amounts.length !== 1) return issues.push('unverified_payout');
    const expected = result === 'split' ? shares / 2n : shares;
    if (amounts[0] !== expected || expected <= 0n) return issues.push('swept_quantity_mismatch');
    item.actualPayout = amounts[0];
  }
  if (item.actualPayout !== item.payout) issues.push('payout_vs_chain');
}

function included({ p }: Item) {
  return !p.orphan && p.status !== 'CANCELLED' && p.orderStatus !== 'RELEASED';
}

function summarize(club: string, rows: Checked[], all: Position[]) {
  const items = rows.filter(included);
  const unmatched = rows.filter((i) => i.p.orphan);
  const excluded = rows.filter((i) => !i.p.orphan && !included(i) && i.ledger !== 0n);
  const closed = items.filter((i) => i.p.closed);
  const verified = closed.filter((i) => i.actualCost !== undefined && i.actualPayout !== undefined);
  const checkedCosts = closed.filter((i) => i.actualCost !== undefined);
  const sum = (rows: Checked[], value: (i: Checked) => bigint) =>
    rows.reduce((total, row) => total + value(row), 0n);
  const ledgerNet = (rows: Checked[], baseline = 0n) =>
    rows.some((i) => i.issues.includes('unknown_collateral'))
      ? null
      : money(sum(rows, (i) => i.ledger) - baseline);
  const recorded = sum(closed, (i) => i.recorded);
  const verifiedRecorded = sum(verified, (i) => i.recorded);
  const actual = sum(verified, (i) => i.actualPayout! - i.actualCost!);
  const issues = new Map<string, number>();
  for (const item of closed) for (const issue of item.issues) addCount(issues, issue);
  let stakeMismatches = 0,
    emptyRounds = 0;
  const rounds = groupBy(
    all.filter((p) => p.round && !p.orphan && p.status !== 'CANCELLED'),
    (p) => p.round!
  );
  for (const members of rounds.values()) {
    if (!members[0].ref) {
      emptyRounds++;
      continue;
    }
    if (members.reduce((total, m) => total + BigInt(m.cost!), 0n) !== BigInt(members[0].stake!))
      stakeMismatches++;
  }
  const open = items.filter((i) => !i.p.closed);
  return {
    club,
    settledMembers: closed.length,
    roundsWithSettlements: new Set(closed.map((i) => i.p.round)).size,
    recordedPnl: money(recorded),
    storedMinusRecorded: money(sum(closed, (i) => BigInt(i.p.pnl!)) - recorded),
    ledgerMinusRecorded: ledgerNet(closed, recorded),
    unmatchedLedgerGroups: unmatched.length,
    unmatchedLedgerNet: ledgerNet(unmatched),
    excludedWithBalance: excluded.length,
    excludedLedgerNet: ledgerNet(excluded),
    verifiedMembers: verified.length,
    unresolvedMembers: closed.length - verified.length,
    recordedOnVerified: verified.length ? money(verifiedRecorded) : null,
    verifiedPnl: verified.length ? money(actual) : null,
    verifiedDelta: verified.length ? money(actual - verifiedRecorded) : null,
    verifiedCostEffect: verified.length
      ? money(sum(verified, (i) => i.cost - i.actualCost!))
      : null,
    verifiedPayoutEffect: verified.length
      ? money(sum(verified, (i) => i.actualPayout! - i.payout))
      : null,
    changedMembers: verified.filter((i) => i.actualPayout! - i.actualCost! !== i.recorded).length,
    verifiedCosts: checkedCosts.length,
    costEffectOnPnl: checkedCosts.length
      ? money(sum(checkedCosts, (i) => i.cost - i.actualCost!))
      : null,
    openMembers: open.length,
    openCostsVerified: open.filter((i) => i.actualCost !== undefined).length,
    stakeMismatches,
    emptyRounds,
    issues: Object.fromEntries(issues),
  };
}

// Complete each phase for the whole snapshot before using any evidence.
// A recovered hash or decoded order can also belong to a different club.
async function parallel(items: Checked[], check: (item: Checked) => Promise<unknown>) {
  let index = 0;
  const worker = async () => {
    while (index < items.length) await check(items[index++]);
  };
  await Promise.all([worker(), worker(), worker()]);
}

export async function audit(
  rows: unknown[],
  chain: ChainReader,
  verifiers: Verifiers = { buy: verifyBuy, payout: verifyPayout }
) {
  const positions = rows.map(normalize);
  const all: Checked[] = positions.filter((p) => p.ref !== null).map(inspect);
  if (new Set(all.map((i) => i.p.ref)).size !== all.length)
    throw new Error('Invalid round snapshot. Duplicate member reference.');
  const active = all.filter(included);
  await parallel(active, (item) => checkBuy(item, chain, verifiers));
  const refs = new Map<string, number>();
  for (const { order, safe, buyRefs, payoutHashes } of all) {
    if (order) addCount(refs, order);
    for (const hash of buyRefs ?? []) addCount(refs, safe + '/' + hash);
    for (const hash of payoutHashes) addCount(refs, hash);
  }
  const duplicates = new Set([...refs].filter(([, n]) => n > 1).map(([key]) => key));
  for (const item of active) {
    const { safe, buyRefs, order, p } = item;
    if (order && duplicates.has(order)) item.issues.push('reused_order');
    if (buyRefs?.some((h) => duplicates.has(safe + '/' + h)))
      item.issues.push('reused_buy_receipt');
    if (item.issues.includes('reused_order') || item.issues.includes('reused_buy_receipt')) {
      delete item.shares;
      delete item.actualCost;
      item.issues = item.issues.filter((issue) => issue !== 'cost_vs_chain');
    }
    // A redemption can sweep the Safe's entire balance of this token.
    if (safe && p.token && !item.payoutHashes.length) duplicates.add(safe + '/' + p.token);
  }
  await parallel(
    active.filter((i) => i.p.closed),
    (item) => checkSettlement(item, chain, duplicates, verifiers)
  );
  const byClub = groupBy(all, (item) => item.p.club);
  const clubs = [...groupBy(positions, (p) => p.club)].map(([club, all]) =>
    summarize(club, byClub.get(club) ?? [], all)
  );
  const exceptions = all
    .filter((i) =>
      included(i)
        ? i.issues.length ||
          (i.p.closed && (i.actualCost === undefined || i.actualPayout === undefined))
        : i.p.orphan || i.ledger !== 0n
    )
    .map((i) => ({
      club: i.p.club,
      round: i.p.round,
      ref: i.p.ref,
      closed: i.p.closed,
      asset: i.buyAsset,
      ledgerNet: i.issues.includes('unknown_collateral') ? null : money(i.ledger),
      recordedCost: i.p.orphan ? null : money(i.cost),
      actualCost: i.actualCost === undefined ? null : money(i.actualCost),
      recordedPayout: i.p.orphan ? null : money(i.payout),
      actualPayout: i.actualPayout === undefined ? null : money(i.actualPayout),
      pnlDelta:
        i.actualCost !== undefined && i.actualPayout !== undefined
          ? money(i.actualPayout - i.actualCost - i.recorded)
          : null,
      issues: included(i)
        ? i.issues
        : [i.p.orphan ? 'unmatched_ledger' : 'excluded_ledger_balance'],
    }));
  return { clubs, exceptions };
}
