export const PICK_WINDOW_DAYS = 30;
export const pickReturnLabel = `Return on picks opened in the last ${PICK_WINDOW_DAYS} days`;

type RoundTime = { createdAt: string | Date };

type Position = {
  commitAmount: string;
  orderId: string | null;
  orderStatus: string | null;
  filledShares?: string | null;
  orderSizeMatched: string | null;
  orderPrice: string | null;
};

type Outcome = {
  status: string;
  outcome: string | null;
  targetOutcome: string;
  _count: { ledgerEntries: number };
};

export type RoundMemberLike = {
  commitAmount: string;
  payoutAmount: string;
  predictionRound: RoundTime;
};

export type OpenRoundMemberLike = Position & {
  predictionRound: RoundTime & Outcome & { targetTokenId: string };
};

export type ClubPerformance = {
  days: number;
  simpleReturn: number | null; // decimal, e.g., 0.12 = 12%
  hasWindowActivity: boolean;
  unpricedPositions: number;
  realizedPnl: string;
  unrealizedPnl: string | null;
};

const SCALE = 1_000_000n;

function decimalMicros(raw: string | null | undefined) {
  if (typeof raw !== 'string') return null;
  const match = /^(\d{1,72})(?:\.(\d{1,6})0*)?$/.exec(raw.trim().replace(/^\./, '0.'));
  if (!match) return null;
  return BigInt(match[1]) * SCALE + BigInt((match[2] ?? '').padEnd(6, '0'));
}

function priceMicros(raw: string | null | undefined) {
  const price = decimalMicros(raw);
  return price != null && price <= SCALE ? price : null;
}

// Only older workers omit filledShares. A null receipt means verification is pending.
export function hasFilledOrder(member: Position) {
  if (member.filledShares !== undefined)
    return member.filledShares != null && /^[1-9]\d*$/.test(member.filledShares);
  return member.orderId != null && member.orderStatus?.toLowerCase() === 'matched';
}

function requiresVerifiedFill(round: Outcome, member: Position) {
  return (
    member.filledShares !== undefined && member.orderId != null && round._count.ledgerEntries > 0
  );
}

// Confirmed shares are already in base units. Old order snapshots can contain
// either base units or whole shares. Only an explicit decimal has clear units.
function sharesFor(round: Outcome, member: Position): bigint | null {
  if (member.filledShares != null)
    return hasFilledOrder(member) ? BigInt(member.filledShares) : null;
  if (requiresVerifiedFill(round, member)) return null;
  if (member.orderSizeMatched?.includes('.')) {
    const matched = decimalMicros(member.orderSizeMatched);
    if (matched) return matched;
  }
  const price = priceMicros(member.orderPrice);
  return price ? (BigInt(member.commitAmount) * SCALE + price / 2n) / price : null;
}

function resolvedValue(round: Outcome, member: Position, shares: bigint | null) {
  // A pUSD order pending reconciliation can still be released in full.
  if (shares == null && requiresVerifiedFill(round, member)) return null;
  const winner = round.outcome?.trim().toLowerCase();
  const target = round.targetOutcome.trim().toLowerCase();
  if (!winner || !target) return null;
  // Even if order enrichment failed, a confirmed loss has no residual value.
  return winner === target ? shares : 0n;
}

export function roundFinancials(
  round: Outcome,
  members: Array<Position & { payoutAmount: string; settledAt: Date | null }>
) {
  let totalCommit = 0n;
  let cost = 0n;
  let shares: bigint | null = 0n;
  let realized = 0n;
  let pending: bigint | null = 0n;
  for (const member of members) {
    const stake = BigInt(member.commitAmount);
    totalCommit += stake;
    // A reservation affects the cash balance immediately, but cannot earn a return.
    if (round.status === 'PENDING' && !member.settledAt && !hasFilledOrder(member)) continue;
    cost += stake;
    const quantity = sharesFor(round, member);
    shares = shares == null || quantity == null ? null : shares + quantity;
    if (round.status === 'SETTLED' || member.settledAt) {
      realized += BigInt(member.payoutAmount) - stake;
    } else if (round.status === 'RESOLVED') {
      const value = resolvedValue(round, member, quantity);
      pending = pending == null || value == null ? null : pending + value - stake;
    }
  }
  return {
    totalCommit: totalCommit.toString(),
    positionCost: cost.toString(),
    totalShares: shares?.toString() ?? null,
    totalPnl: realized.toString(),
    resolvedPnl:
      round.status === 'RESOLVED' && pending != null ? (realized + pending).toString() : null,
    // This is the entry cost per share across every member, including fees.
    orderPrice: cost > 0n && shares ? String(Number(cost) / Number(shares)) : null,
  };
}

export function roundReturnPercent(
  round: ReturnType<typeof roundFinancials> & { status: string },
  midpoint: string | null | undefined
): number | null {
  const amount = round.status === 'PENDING' ? round.positionCost : round.totalCommit;
  const cost = Number(amount);
  if (!(cost > 0)) return null;
  if (round.status === 'SETTLED') return (Number(round.totalPnl) / cost) * 100;
  if (round.status === 'RESOLVED' && round.resolvedPnl != null)
    return (Number(round.resolvedPnl) / cost) * 100;
  const mark = priceMicros(midpoint);
  if (
    (round.status !== 'COMMITTED' && round.status !== 'PENDING') ||
    mark == null ||
    !round.totalShares ||
    !/^[1-9]\d*$/.test(round.totalShares) ||
    !/^[1-9]\d*$/.test(amount)
  )
    return null;
  const basis = BigInt(amount) * SCALE;
  return (Number(mark * BigInt(round.totalShares) - basis) / Number(basis)) * 100;
}

// Cost-weighted returns for picks opened during the window. Keep every
// member's cost in the denominator, and withhold the return if any mark is missing.
export function computeClubPerformanceFromRounds(
  members: RoundMemberLike[],
  days = PICK_WINDOW_DAYS,
  now = new Date(),
  openPositions?: {
    members: OpenRoundMemberLike[];
    prices: Map<string, string>;
  }
): ClubPerformance {
  const cutoff = now.getTime() - days * 86_400_000;
  const inWindow = (round: RoundTime) => {
    const time = new Date(round.createdAt).getTime();
    return time >= cutoff && time <= now.getTime();
  };
  let cost = 0n;
  let payouts = 0n;
  for (const member of members) {
    if (!inWindow(member.predictionRound)) continue;
    cost += BigInt(member.commitAmount);
    payouts += BigInt(member.payoutAmount);
  }

  const open = openPositions?.members.filter((member) => inWindow(member.predictionRound)) ?? [];
  return { days, ...computePickReturns(cost, payouts, open, openPositions?.prices) };
}

// Profiles filter individual positions by date. Rankings aggregate closed rounds
// in Postgres first. Both value the remaining shares at the same precision.
export function computePickReturns(
  settledCost: bigint,
  payouts: bigint,
  open: OpenRoundMemberLike[],
  prices = new Map<string, string>()
): Omit<ClubPerformance, 'days'> {
  const realized = payouts - settledCost;
  let unpricedPositions = 0;
  // Accumulate mark values at full precision and round only once at the end.
  let openCost = 0n;
  let scaledValue = 0n;
  for (const member of open) {
    const round = member.predictionRound;
    openCost += BigInt(member.commitAmount);
    const shares = sharesFor(round, member);
    if (round.status === 'RESOLVED') {
      const value = resolvedValue(round, member, shares);
      if (value == null) unpricedPositions++;
      else scaledValue += value * SCALE;
    } else {
      const price = priceMicros(prices.get(round.targetTokenId));
      if (price == null || shares == null) unpricedPositions++;
      else scaledValue += price * shares;
    }
  }
  const totalCost = settledCost + openCost;
  const unrealized = (scaledValue + SCALE / 2n) / SCALE - openCost;
  return {
    simpleReturn:
      unpricedPositions || !totalCost
        ? null
        : Number((realized - openCost) * SCALE + scaledValue) / Number(totalCost * SCALE),
    hasWindowActivity: totalCost > 0n,
    unpricedPositions,
    realizedPnl: realized.toString(),
    unrealizedPnl: unpricedPositions ? null : unrealized.toString(),
  };
}
