import type { ReactNode } from 'react';
import { Card, CardContent } from '@prediction-club/ui';

type ClubMetricsPanelProps = {
  activeVolumeText: string;
  returnPct: number | null;
  membersCount: number;
  activePredictionsCount: number;
  totalPredictionsCount: number;
  children: ReactNode;
};

export function ClubMetricsPanel({
  activeVolumeText,
  returnPct,
  membersCount,
  activePredictionsCount,
  totalPredictionsCount,
  children,
}: ClubMetricsPanelProps) {
  return (
    <Card className="bg-muted">
      <CardContent className="space-y-4 p-5">
        <h2 className="text-lg">Club stats</h2>
        <div>
          <dl className="grid grid-cols-[1fr_auto] gap-3 text-sm text-muted-foreground [&_dd]:text-right [&_dd]:font-semibold [&_dd]:tabular-nums [&_dd]:text-primary">
            <dt>Members</dt>
            <dd>{membersCount}</dd>
            <dt>Total predictions</dt>
            <dd>{totalPredictionsCount}</dd>
            <dt>Open predictions</dt>
            <dd>{activePredictionsCount}</dd>
            <dt>Money in play</dt>
            <dd>{activeVolumeText}</dd>
            <dt>30-day return</dt>
            <dd>
              {returnPct == null ? '—' : `${returnPct > 0 ? '+' : ''}${returnPct.toFixed(1)}%`}
            </dd>
          </dl>
          <p className="mt-1 text-xs text-muted-foreground">
            {returnPct == null ? 'No activity in this period' : 'Includes open and settled picks'}
          </p>
        </div>
        <div className="border-t pt-4">{children}</div>
      </CardContent>
    </Card>
  );
}
