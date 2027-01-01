import type { PredictionRound } from '@/hooks/use-club-queries';

type PredictionLabel = {
  text: string;
  variant: 'default' | 'success' | 'destructive' | 'secondary';
  detail?: string;
};

function dateText(date: Date) {
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function predictionLabel(
  round: Pick<
    PredictionRound,
    'status' | 'outcome' | 'targetOutcome' | 'marketEndAt' | 'resolvedAt'
  >,
  now = Date.now()
): PredictionLabel {
  switch (round.status) {
    case 'PENDING':
      return { text: 'Order pending', variant: 'default' };
    case 'COMMITTED': {
      const end = Date.parse(round.marketEndAt ?? '');
      if (end <= now)
        return {
          text: 'Awaiting result',
          variant: 'default',
          detail: 'Waiting for Polymarket to confirm the result',
        };
      return {
        text: 'Live',
        variant: 'default',
        detail: Number.isFinite(end) ? 'Expected close ' + dateText(new Date(end)) : undefined,
      };
    }
    case 'RESOLVED':
    case 'SETTLED': {
      const target = round.targetOutcome?.trim().toLowerCase();
      const outcome = round.outcome?.trim().toLowerCase();
      const resolved = Date.parse(round.resolvedAt ?? '');
      const detail = Number.isFinite(resolved)
        ? 'Resolved ' + dateText(new Date(resolved))
        : undefined;
      const pending = round.status === 'RESOLVED';
      if (round.outcome === '50/50')
        return {
          text: pending ? '50/50 split · payout pending' : '50/50 split',
          variant: 'secondary',
          detail,
        };
      if (!outcome || !target)
        return { text: pending ? 'Settlement pending' : 'Settled', variant: 'secondary', detail };
      if (outcome !== target)
        return {
          text: pending ? 'Lost · settlement pending' : 'Lost',
          variant: 'destructive',
          detail,
        };
      return { text: pending ? 'Won · payout pending' : 'Won', variant: 'success', detail };
    }
    case 'CANCELLED':
      return { text: 'Cancelled', variant: 'secondary' };
    default:
      return { text: 'Status unavailable', variant: 'secondary' };
  }
}
