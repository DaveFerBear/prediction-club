import { prisma, Prisma } from '@prediction-club/db';
import { parseUnits } from 'viem';
import { activeRoundWhere, effectiveRoundStatus } from './round-status';

export type AdminRange = '24h' | '7d' | '30d';
export type AdminFilter = 'all' | 'placed' | 'unfilled';
export type AdminQuery = { range: AdminRange; filter: AdminFilter; page: number };

const HOUR = 3_600_000;
const PAGE_SIZE = 10;
// Older workers record exchange matches. Receipt-aware workers also store
// confirmed share quantities, and a match alone no longer establishes a fill.
const tracksReceipts = 'filledShares' in Prisma.PredictionRoundMemberScalarFieldEnum;
const roundSelect = {
  id: true,
  conditionId: true,
  createdAt: true,
  status: true,
  settledAt: true,
  targetOutcome: true,
  outcome: true,
  marketTitle: true,
  marketSlug: true,
  club: { select: { name: true, slug: true, isPublic: true } },
  _count: { select: { ledgerEntries: { where: { type: 'COMMIT', asset: 'pUSD' } } } },
  members: {
    select: {
      commitAmount: true,
      payoutAmount: true,
      settledAt: true,
      orderId: true,
      orderStatus: true,
      orderPrice: true,
      orderSizeMatched: true,
      ...(tracksReceipts && { filledShares: true }),
    },
  },
} satisfies Prisma.PredictionRoundSelect;

type Round = Prisma.PredictionRoundGetPayload<{ select: typeof roundSelect }>;

type Member = Round['members'][number] & { filledShares?: string | null };

function quantity(member: Member, requiresReceipt: boolean) {
  if (member.filledShares != null) return BigInt(member.filledShares);
  if (requiresReceipt && member.orderId) return null;
  // Historical integer sizes have ambiguous units. Only decimal snapshots
  // identify whole shares reliably. Otherwise estimate from entry price.
  const matched = member.orderSizeMatched?.trim();
  if (matched && /^\d*\.\d{1,6}0*$/.test(matched)) {
    const shares = parseUnits(matched, 6);
    if (shares > 0n) return shares;
  }
  const raw = member.orderPrice?.trim();
  if (!raw || !/^(?:0?\.\d{1,6}0*|1(?:\.0+)?)$/.test(raw)) return null;
  const price = parseUnits(raw, 6);
  return price ? (BigInt(member.commitAmount) * 1_000_000n + price / 2n) / price : null;
}

function clubPick(round: Round) {
  const status = effectiveRoundStatus(round);
  const requiresReceipt = tracksReceipts && round._count.ledgerEntries > 0;
  let filled = 0;
  let settled = 0;
  let awaiting = 0;
  let submitting = false;
  let historical = false;
  let shares: bigint | null = 0n;
  let cost = 0n;
  let openCost = 0n;
  let pendingCost = 0n;
  let pnl = 0n;
  const members: Member[] = status === 'CANCELLED' ? [] : round.members;
  for (const member of members) {
    if (member.orderStatus === 'RELEASED' || member.orderStatus === 'REJECTED') continue;
    const amount = BigInt(member.commitAmount);
    if (amount <= 0n) continue;
    const paid = status === 'SETTLED' || member.settledAt != null;
    const matched =
      !tracksReceipts && member.orderId && member.orderStatus?.toLowerCase() === 'matched';
    const placed =
      member.filledShares != null
        ? BigInt(member.filledShares) > 0n
        : matched || (status !== 'PENDING' && (paid || !requiresReceipt));
    if (!placed) {
      awaiting++;
      pendingCost += amount;
      submitting ||= !!(member.orderId || member.orderStatus);
      continue;
    }

    filled++;
    cost += amount;
    historical ||= member.filledShares == null;
    const size = quantity(member, requiresReceipt);
    shares = shares == null || size == null ? null : shares + size;
    if (paid) {
      settled++;
      pnl += BigInt(member.payoutAmount) - amount;
    } else {
      openCost += amount;
    }
  }

  return {
    id: round.id,
    conditionId: round.conditionId.toLowerCase(),
    kind: filled ? ('placed' as const) : ('unfilled' as const),
    time: round.createdAt.getTime(),
    title: round.marketTitle || round.marketSlug,
    pick: round.targetOutcome,
    club: round.club,
    marketSlug: round.marketSlug,
    outcome: round.outcome,
    status,
    submitting,
    awaiting,
    pendingCost: pendingCost.toString(),
    historical,
    participants: round.members.length,
    filled,
    settled,
    cost: cost.toString(),
    shares: shares?.toString() ?? null,
    openCost: openCost.toString(),
    pnl: settled ? pnl.toString() : null,
  };
}

type ClubPick = ReturnType<typeof clubPick>;

function activity(picks: ClubPick[], start: number, end: number, step: number) {
  // Keep both partial endpoints of the trailing window. Empty intervals are real zeroes.
  const base = Math.floor(start / step) * step;
  const buckets = Array.from({ length: Math.floor((end - base) / step) + 1 }, (_, i) => ({
    time: base + i * step,
    placed: 0,
    unfilled: 0,
    cost: 0n,
  }));
  for (const pick of picks) {
    const point = buckets[Math.floor((pick.time - base) / step)];
    point[pick.kind]++;
    point.cost += BigInt(pick.cost);
  }
  return buckets.map((point) => ({ ...point, cost: point.cost.toString() }));
}

function summarize(picks: ClubPick[]) {
  const placed = picks.filter((pick) => pick.kind === 'placed');
  return {
    clubPicks: picks.length,
    activeClubs: new Set(picks.map((pick) => pick.club.slug)).size,
    placed: placed.length,
    cost: placed.reduce((sum, pick) => sum + BigInt(pick.cost), 0n).toString(),
    pnl: placed.reduce((sum, pick) => sum + BigInt(pick.pnl ?? '0'), 0n).toString(),
    settled: placed.reduce((sum, pick) => sum + pick.settled, 0),
  };
}

async function systemSnapshot(tx: Prisma.TransactionClient, picks: ClubPick[]) {
  const [clubs, users, wallets, errors] = await Promise.all([
    tx.club.count(),
    tx.user.count(),
    tx.clubWallet.count({ where: { provisioningStatus: 'READY', isDisabled: false } }),
    tx.predictionRound.count({
      where: { status: 'RESOLVED', settledAt: null, redemptionError: { not: null } },
    }),
  ]);
  const open = picks.filter((pick) => pick.openCost !== '0' && pick.status !== 'RESOLVED');
  return {
    clubs,
    users,
    wallets,
    openMarkets: new Set(open.map((pick) => pick.conditionId)).size,
    errors,
    open: open.length,
    openCost: open.reduce((sum, pick) => sum + BigInt(pick.openCost), 0n).toString(),
    awaiting: picks.reduce((sum, pick) => sum + pick.awaiting, 0),
    pendingCost: picks.reduce((sum, pick) => sum + BigInt(pick.pendingCost), 0n).toString(),
    resolving: picks.filter((pick) => pick.status === 'RESOLVED').length,
  };
}

function recentPredictions(picks: ClubPick[], { filter, page }: AdminQuery) {
  const matches = filter === 'all' ? picks : picks.filter((pick) => pick.kind === filter);
  const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const items = matches.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  return { items, filter, page: current, pages, total: matches.length };
}

export function loadAdminOverview(query: AdminQuery, now = new Date()) {
  const end = now.getTime();
  const days = { '24h': 1, '7d': 7, '30d': 30 }[query.range];
  const start = end - days * 24 * HOUR;
  const window = { gte: new Date(start), lte: now };
  // One snapshot keeps member fills, settlements, counts and the paged feed in sync.
  return prisma.$transaction(
    async (tx) => {
      const rounds = await tx.predictionRound.findMany({
        where: { OR: [{ createdAt: window }, activeRoundWhere] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: roundSelect,
      });
      const all = rounds.map(clubPick);
      const picks = all.filter((pick) => pick.time >= start && pick.time <= end);
      return {
        generatedAt: end,
        range: query.range,
        summary: summarize(picks),
        activity: activity(picks, start, end, days === 1 ? HOUR : 24 * HOUR),
        system: await systemSnapshot(tx, all),
        recent: recentPredictions(picks, query),
      };
    },
    { isolationLevel: 'RepeatableRead' }
  );
}

export type AdminOverview = Awaited<ReturnType<typeof loadAdminOverview>>;
export type AdminPrediction = AdminOverview['recent']['items'][number];
