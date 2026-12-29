'use client';

import Link from 'next/link';
import {
  TrendingUp,
  CheckCircle2,
  Coins,
  Info,
  LockKeyhole,
  RefreshCw,
  Target,
} from 'lucide-react';
import {
  Button,
  Card,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  cn,
} from '@prediction-club/ui';
import { useAdminOverview } from '@/hooks/use-admin-overview';
import type { AdminOverview } from '@/lib/admin-overview';
import { signInHref } from '@/lib/sign-in';
import { ActivityChart } from './activity-chart';
import { count, dollars, pnlColor } from './format';
import { RecentPredictions } from './recent-predictions';

function KeyMetrics({ summary }: Pick<AdminOverview, 'summary'>) {
  const { clubPicks, activeClubs, placed, cost, pnl, settled } = summary;
  const metrics = [
    {
      name: 'Predictions made',
      value: count(clubPicks),
      detail: `${count(activeClubs)} active ${activeClubs === 1 ? 'club' : 'clubs'}`,
      icon: Target,
      tint: 'text-brand bg-brand-soft',
    },
    {
      name: 'Positions placed',
      value: count(placed),
      detail: clubPicks
        ? `${Math.round((placed / clubPicks) * 100)}% of club picks`
        : 'No club picks',
      icon: CheckCircle2,
      tint: 'text-success bg-success-soft',
    },
    {
      name: 'Total invested',
      value: dollars(cost),
      detail: placed
        ? `${dollars(BigInt(cost) / BigInt(placed))} avg. position`
        : 'No positions placed',
      icon: Coins,
      tint: 'text-violet-700 bg-violet-100',
    },
    {
      name: 'Realized P&L',
      value: settled ? dollars(pnl, true) : '—',
      detail: `${count(settled)} settled ${settled === 1 ? 'order' : 'orders'}`,
      color: pnlColor(pnl),
      icon: TrendingUp,
      tint: 'text-peach bg-peach-soft',
    },
  ];
  return (
    <dl className="grid grid-cols-2 gap-2.5 md:grid-cols-4 md:gap-4">
      {metrics.map(({ name, value, detail, icon: Icon, tint, color }) => (
        <Card key={name} className="p-3 sm:px-[18px] sm:py-4">
          <dt className="flex items-center gap-2 text-xs font-medium text-muted-foreground sm:text-[13px]">
            <span
              className={cn('hidden h-6 w-6 place-items-center rounded-sm min-[390px]:grid', tint)}
            >
              <Icon size={15} strokeWidth={2.2} aria-hidden />
            </span>
            {name}
          </dt>
          <dd
            className={cn(
              'mt-2 break-words text-[22px] font-semibold leading-tight tracking-tight tabular-nums sm:text-[30px]',
              color
            )}
          >
            {value}
          </dd>
          <dd className="mt-1 text-xs text-muted-foreground">{detail}</dd>
        </Card>
      ))}
    </dl>
  );
}

function SystemSnapshot({ system }: Pick<AdminOverview, 'system'>) {
  const totals = [
    ['Clubs', system.clubs],
    ['Users', system.users],
    ['Ready wallets', system.wallets],
    ['Open markets', system.openMarkets],
  ] as const;
  return (
    <Card className="flex flex-col p-4 sm:p-5">
      <h2 className="text-lg">System now</h2>
      <dl className="mt-4 grid grid-cols-2 gap-x-5 gap-y-2 sm:grid-cols-4 lg:grid-cols-2 lg:gap-y-3">
        {totals.map(([name, value]) => (
          <div
            key={name}
            className="max-sm:flex max-sm:flex-wrap max-sm:items-baseline max-sm:justify-between"
          >
            <dt className="text-xs text-muted-foreground">{name}</dt>
            <dd className="font-semibold tracking-tight tabular-nums sm:text-xl">{count(value)}</dd>
          </div>
        ))}
      </dl>
      <dl className="mt-4 grid flex-1 gap-2 border-t pt-4 text-[13px] [&>div]:flex [&>div]:items-center [&>div]:justify-between [&_dd]:font-semibold [&_dd]:tabular-nums [&_dt]:text-muted-foreground">
        <div>
          <dt>Open positions</dt>
          <dd>
            {count(system.open)} · {dollars(system.openCost)}
          </dd>
        </div>
        <div>
          <dt>Pending orders</dt>
          <dd>
            {count(system.awaiting)} · {dollars(system.pendingCost)}
          </dd>
        </div>
        <div>
          <dt>Awaiting settlement</dt>
          <dd>
            {count(system.resolving)}
            {system.errors > 0 && (
              <span className="ml-2 text-destructive">({count(system.errors)} with errors)</span>
            )}
          </dd>
        </div>
      </dl>
    </Card>
  );
}

function MetricGuide() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          size="icon"
          variant="ghost"
          aria-label="How totals are calculated"
          className="h-8 w-8 text-muted-foreground"
        >
          <Info size={16} aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        collisionPadding={16}
        className="w-80 max-w-[calc(100vw-2rem)] space-y-2 text-[13px]"
      >
        <h2 className="text-base">How totals are calculated</h2>
        <p>
          The time range includes picks made by any club during that period. Each club that made a
          pick counts once as active.
        </p>
        <p>
          A pick counts as placed once at least one member order fills. Unfilled picks include
          pending and cancelled orders. Position sizes include fees. Realized P&amp;L includes only
          settled orders from those picks.
        </p>
        <p>
          System now covers all dates. It shows open positions at cost and pending reservations. A
          market with open positions in several clubs counts once.
        </p>
      </PopoverContent>
    </Popover>
  );
}

export function AdminOverviewView() {
  const view = useAdminOverview();
  if (view.tag === 'loading') {
    return (
      <div aria-label="Loading overview" aria-busy className="space-y-4">
        <Skeleton className="h-9 w-52" />
        <Skeleton className="h-32" />
        <Skeleton className="h-72" />
      </div>
    );
  }
  if (view.tag !== 'ready') {
    return (
      <div className="space-y-4 py-16 text-center">
        <LockKeyhole className="mx-auto text-muted-foreground" aria-hidden />
        <h1 className="text-2xl">System overview</h1>
        {view.tag === 'error' ? (
          <>
            <p role="alert">The overview is temporarily unavailable.</p>
            <Button onClick={() => void view.retry()}>Try again</Button>
          </>
        ) : view.tag === 'signedOut' ? (
          <Button asChild>
            <Link href={signInHref('/admin')}>Sign in as an administrator</Link>
          </Button>
        ) : (
          <p className="text-muted-foreground">
            This account does not have system administrator access.
          </p>
        )}
      </div>
    );
  }

  const { data, isValidating, error, refresh, setRange, setFilter, setPage } = view;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-1">
        <div className="flex items-center gap-1">
          <h1 className="text-2xl sm:text-3xl">System overview</h1>
          <MetricGuide />
        </div>
        <div className="flex w-full items-center justify-between gap-3 sm:w-auto">
          <Button
            variant="ghost"
            size="sm"
            className="gap-2 px-1 text-xs font-medium text-muted-foreground"
            onClick={refresh}
            disabled={isValidating}
            title="Refresh overview"
          >
            <RefreshCw
              size={14}
              aria-hidden
              className={isValidating ? 'motion-safe:animate-spin' : ''}
            />
            <span className="max-[360px]:sr-only">Updated</span>
            {new Date(data.generatedAt).toLocaleTimeString('en-US', {
              hour: 'numeric',
              minute: '2-digit',
            })}
          </Button>
          <div
            role="group"
            aria-label="Time range"
            className="flex gap-0.5 rounded-md border bg-muted p-0.5"
          >
            {(['24h', '7d', '30d'] as const).map((range) => (
              <Button
                key={range}
                variant="ghost"
                size="sm"
                aria-pressed={range === data.range}
                className="min-h-8 rounded-[7px] px-3 text-xs uppercase text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
                onClick={() => setRange(range)}
              >
                {range}
              </Button>
            ))}
          </div>
        </div>
      </div>
      {error && (
        <p role="status" className="text-peach">
          Refresh failed. Showing the last available overview.
        </p>
      )}
      <KeyMetrics summary={data.summary} />
      <div className="grid gap-4 lg:grid-cols-[1.9fr_1fr]">
        <ActivityChart activity={data.activity} range={data.range} />
        <SystemSnapshot system={data.system} />
      </div>
      <RecentPredictions
        recent={data.recent}
        now={data.generatedAt}
        setFilter={setFilter}
        setPage={setPage}
      />
    </div>
  );
}
