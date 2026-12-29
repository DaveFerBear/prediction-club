import Link from 'next/link';
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { formatUsdAmount } from '@prediction-club/shared';
import { Button, Card, cn } from '@prediction-club/ui';
import { clubDisplayName } from '@/components/club-icon';
import type { AdminFilter, AdminOverview, AdminPrediction } from '@/lib/admin-overview';
import { count, dollars, pnlColor, timeAgo } from './format';

const filters = [
  ['all', 'All'],
  ['placed', 'Placed'],
  ['unfilled', 'Unfilled'],
] as const;

function status(row: AdminPrediction) {
  if (row.status === 'CANCELLED') return ['Cancelled', 'bg-slate-400'];
  if (row.kind === 'unfilled') return [row.submitting ? 'Confirming' : 'Pending', 'bg-amber-500'];
  if (row.status === 'SETTLED') return ['Settled', 'bg-emerald-600'];
  if (row.status === 'RESOLVED') return ['Settling', 'bg-violet-500'];
  if (row.filled < row.participants) return ['Partial fill', 'bg-blue-500'];
  return ['Placed', 'bg-blue-600'];
}

function PredictionDetails({ row }: { row: AdminPrediction }) {
  const timestamp = new Date(row.time).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  return (
    <div className="space-y-2 bg-muted px-4 py-3 text-[13px] text-muted-foreground [overflow-wrap:anywhere] sm:px-5">
      <p className="font-semibold text-foreground">
        {row.title} · {row.pick}
      </p>
      <div className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
        <span>
          {row.filled} of {row.participants} member orders filled
        </span>
        {row.awaiting > 0 && (
          <span>
            {row.awaiting} pending · {dollars(row.pendingCost)} reserved
          </span>
        )}
        {row.shares && row.shares !== '0' && (
          <>
            <span>{formatUsdAmount(row.shares, 6, 6).replace(/\.?0+$/, '')} shares</span>
            <span>{((Number(row.cost) * 100) / Number(row.shares)).toFixed(2)}¢ avg. cost</span>
          </>
        )}
        {row.outcome && <span>Result · {row.outcome}</span>}
        {row.settled > 0 && <span>{row.settled} settled</span>}
      </div>
      {row.historical && (
        <p>Historical position. Share quantities may be estimated from the recorded price.</p>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {row.club.isPublic && (
          <Link href={`/clubs/${row.club.slug}`} className="font-medium text-brand hover:underline">
            {clubDisplayName(row.club.name)}
          </Link>
        )}
        <a
          className="inline-flex items-center gap-1 font-medium text-brand hover:underline"
          href={`https://polymarket.com/market/${row.marketSlug}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          View market <ArrowUpRight size={14} aria-hidden />
        </a>
        <span>{timestamp}</span>
      </div>
    </div>
  );
}

const desktopColumns = 'lg:grid-cols-[minmax(0,1fr)_76px_104px_100px_92px_78px_16px] lg:gap-x-3';

function PredictionRow({ row, now }: { row: AdminPrediction; now: number }) {
  const [label, dot] = status(row);
  const pick = row.pick.toLowerCase();
  return (
    <details className="group border-t">
      <summary
        className={cn(
          'grid cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto_16px] items-center gap-x-2 gap-y-1 px-4 py-3 hover:bg-muted sm:px-5 [&::-webkit-details-marker]:hidden',
          desktopColumns
        )}
      >
        <span className="min-w-0 max-lg:col-span-2">
          <span className="block font-semibold max-lg:line-clamp-2 max-lg:break-words lg:truncate">
            {row.title}
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            {clubDisplayName(row.club.name)}
            <span className="lg:hidden"> · {timeAgo(row.time, now)}</span>
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-2 max-lg:col-start-1 max-lg:row-start-2">
          <span
            className={cn(
              'truncate rounded-sm bg-brand-soft px-2 py-0.5 text-xs font-semibold text-brand',
              pick === 'yes' && 'bg-success-soft text-success',
              pick === 'no' && 'bg-peach-soft text-peach'
            )}
          >
            {row.pick}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-xs lg:hidden">
            <span className={cn('h-2 w-2 rounded-full', dot)} />
            {label}
          </span>
        </span>
        <span className="hidden items-center gap-2 text-[13px] lg:flex">
          <span className={cn('h-2 w-2 rounded-full', dot)} />
          {label}
        </span>
        <span className="text-right text-[13px] font-semibold tabular-nums max-lg:row-start-2">
          {row.kind === 'placed' ? (
            <>
              {dollars(row.cost)}
              {row.pnl != null && (
                <span className={cn('ml-2 text-xs max-[370px]:block lg:hidden', pnlColor(row.pnl))}>
                  {dollars(row.pnl, true)} P&amp;L
                </span>
              )}
            </>
          ) : (
            <span className="font-normal text-muted-foreground">—</span>
          )}
        </span>
        <span className="text-right text-[13px] font-medium tabular-nums max-lg:hidden">
          {row.kind === 'placed' && row.pnl != null ? (
            <span className={pnlColor(row.pnl)}>{dollars(row.pnl, true)}</span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </span>
        <span className="text-right text-xs tabular-nums text-muted-foreground max-lg:hidden">
          {timeAgo(row.time, now)}
        </span>
        <ChevronDown
          size={16}
          aria-hidden
          className="text-muted-foreground group-open:rotate-180 max-lg:col-start-3 max-lg:row-span-2 max-lg:row-start-1"
        />
      </summary>
      <PredictionDetails row={row} />
    </details>
  );
}

type Props = {
  recent: AdminOverview['recent'];
  now: number;
  setFilter: (filter: AdminFilter) => void;
  setPage: (page: number) => void;
};

export function RecentPredictions({ recent, now, setFilter, setPage }: Props) {
  const { page, pages, items, total, filter } = recent;
  return (
    <Card className="overflow-clip">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-4 sm:px-5">
        <h2 className="text-lg">Recent predictions</h2>
        <div role="group" aria-label="Filter predictions" className="flex flex-wrap gap-0.5">
          {filters.map(([key, label]) => (
            <Button
              key={key}
              variant="ghost"
              size="sm"
              aria-pressed={key === filter}
              onClick={() => setFilter(key)}
              className="min-h-8 rounded-md px-2 text-xs text-muted-foreground aria-pressed:bg-brand-soft aria-pressed:text-brand sm:px-3 sm:text-[13px]"
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      {items.length === 0 ? (
        <p className="border-t py-12 text-center text-muted-foreground">
          No predictions match this view.
        </p>
      ) : (
        <>
          <div
            className={cn(
              'hidden border-t bg-muted px-5 py-2 text-xs font-medium text-muted-foreground lg:grid',
              desktopColumns
            )}
          >
            <span>Market / Club</span>
            <span>Pick</span>
            <span>Status</span>
            <span className="text-right">Position size</span>
            <span className="text-right">Realized P&L</span>
            <span className="text-right">Made</span>
          </div>
          {items.map((row) => (
            <PredictionRow key={row.id} row={row} now={now} />
          ))}
        </>
      )}
      {pages > 1 && (
        <div className="flex items-center justify-between gap-2 border-t px-4 py-2 text-xs text-muted-foreground sm:px-5">
          <span>{count(total)} predictions</span>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              aria-label="Previous page"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeft size={16} />
            </Button>
            <span>
              {page} of {pages}
            </span>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Next page"
              disabled={page >= pages}
              onClick={() => setPage(page + 1)}
            >
              <ChevronRight size={16} />
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
