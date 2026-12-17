import type { PredictionRoundStatus, Prisma } from '@prediction-club/db';

// Some legacy payouts stamped settledAt but left the round RESOLVED. The
// worker never settles them twice. Present the same lifetime on every read.
export function effectiveRoundStatus(round: {
  status: PredictionRoundStatus;
  settledAt: Date | null;
}): PredictionRoundStatus {
  return round.status !== 'CANCELLED' && round.settledAt ? 'SETTLED' : round.status;
}

export const activeRoundWhere: Prisma.PredictionRoundWhereInput = {
  status: { in: ['PENDING', 'COMMITTED', 'RESOLVED'] },
  settledAt: null,
};

export function roundStatusWhere(status?: PredictionRoundStatus): Prisma.PredictionRoundWhereInput {
  if (!status) return {};
  if (status === 'CANCELLED') return { status };
  if (status === 'SETTLED') {
    return {
      OR: [{ status }, { status: { not: 'CANCELLED' }, settledAt: { not: null } }],
    };
  }
  return { status, settledAt: null };
}

// A partial execution can release an unfilled member without cancelling
// everyone else's position. Legacy rows with no order status still count.
export const participatingMemberWhere: Prisma.PredictionRoundMemberWhereInput = {
  OR: [{ orderStatus: null }, { orderStatus: { not: 'RELEASED' } }],
};
