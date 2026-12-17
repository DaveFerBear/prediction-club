'use client';

import { type ReactNode, useState } from 'react';
import { formatUsdAmount } from '@prediction-club/shared';
import { Badge, Card, CardContent } from '@prediction-club/ui';
import { ChevronDown } from 'lucide-react';
import type { PredictionRound } from '@/hooks';
import { usePolymarketMarketData } from '@/hooks';
import { predictionLabel } from '@/lib/prediction-labels';
import { PredictionPriceChart } from './PredictionPriceChart';

type PredictionRoundListItemProps = {
  round: PredictionRound;
};

function computeReturnPercent(
  round: PredictionRound,
  midpoint: string | null | undefined
): number | null {
  if (round.status === 'SETTLED') {
    const commit = Number(round.totalCommit);
    if (!commit) return null;
    return (Number(round.totalPnl) / commit) * 100;
  }

  if (round.status === 'COMMITTED' && round.orderPrice != null && midpoint) {
    const entry = Number(round.orderPrice);
    if (!entry) return null;
    return ((Number(midpoint) - entry) / entry) * 100;
  }

  return null;
}

function ReturnBadge({ round }: { round: PredictionRound }) {
  const shouldFetchLive = round.status === 'COMMITTED' && round.orderPrice != null;
  const { data: marketData } = usePolymarketMarketData(
    shouldFetchLive ? round.targetTokenId : undefined
  );

  const rawMidpoint = marketData?.price?.midpoint;
  const midpoint =
    typeof rawMidpoint === 'string'
      ? rawMidpoint
      : rawMidpoint && typeof rawMidpoint === 'object' && 'mid' in rawMidpoint
        ? (rawMidpoint as { mid: string }).mid
        : null;
  const returnPct = computeReturnPercent(round, midpoint);
  if (returnPct == null || !Number.isFinite(returnPct)) return null;

  const isPositive = returnPct >= 0;
  return (
    <Badge variant={isPositive ? 'success' : 'destructive'} className="tabular-nums">
      {isPositive ? '+' : ''}
      {returnPct.toFixed(1)}%
    </Badge>
  );
}

function renderCommentary(markdown: string): ReactNode[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const nodes: ReactNode[] = [];
  let paragraph: string[] = [];
  let listItems: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const text = paragraph.join(' ').trim();
    if (text.length > 0) {
      nodes.push(
        <p key={`p-${nodes.length}`} className="mb-1 break-words last:mb-0">
          {text}
        </p>
      );
    }
    paragraph = [];
  };

  const flushList = () => {
    if (listItems.length === 0) return;
    nodes.push(
      <ul key={`ul-${nodes.length}`} className="mb-1 list-disc space-y-0.5 pl-5 last:mb-0">
        {listItems.map((item, idx) => (
          <li key={`li-${idx}`} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    );
    listItems = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }

    if (line.startsWith('### ')) {
      flushParagraph();
      flushList();
      nodes.push(
        <h4
          key={`h-${nodes.length}`}
          className="mb-1 text-sm font-semibold text-[color:var(--club-text-primary)]"
        >
          {line.slice(4)}
        </h4>
      );
      continue;
    }

    if (line.startsWith('- ')) {
      flushParagraph();
      listItems.push(line.slice(2).trim());
      continue;
    }

    flushList();
    paragraph.push(line);
  }

  flushParagraph();
  flushList();
  return nodes;
}

export function PredictionRoundListItem(props: PredictionRoundListItemProps) {
  const { round } = props;
  const label = predictionLabel(round);
  const [chartExpanded, setChartExpanded] = useState(false);
  const hasOrderPrice = round.orderPrice != null;

  return (
    <Card className="overflow-hidden border-[color:var(--club-border-soft)] bg-white shadow-sm">
      <CardContent className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="break-words text-base font-semibold text-[color:var(--club-text-primary)] md:text-lg">
              <a
                href={`https://polymarket.com/market/${round.marketSlug}`}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:underline"
              >
                {round.marketTitle || 'Untitled Market'}
              </a>
            </h3>
            <div className="mt-1 text-xs text-muted-foreground">
              Created {new Date(round.createdAt).toLocaleDateString()}
            </div>
            {label.detail && (
              <div className="mt-1 text-xs text-muted-foreground">{label.detail}</div>
            )}
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:flex-nowrap">
            <Badge variant={label.variant}>{label.text}</Badge>
            <ReturnBadge round={round} />
          </div>
        </div>

        <div className="mt-4 grid gap-2 text-sm md:grid-cols-3">
          <div className="rounded-lg border border-[color:var(--club-border-soft)] px-3 py-2">
            <div className="text-xs text-muted-foreground">Total stake</div>
            <div className="break-words font-medium">${formatUsdAmount(round.stakeTotal)}</div>
          </div>
          <div className="rounded-lg border border-[color:var(--club-border-soft)] px-3 py-2">
            <div className="text-xs text-muted-foreground">Participants</div>
            <div className="break-words font-medium">{round._count.members}</div>
          </div>
          <div className="rounded-lg border border-[color:var(--club-border-soft)] px-3 py-2">
            <div className="text-xs text-muted-foreground">Club pick</div>
            <div className="break-words font-medium">{round.targetOutcome}</div>
          </div>
        </div>
        {round.commentary ? (
          <div className="mt-3 rounded-lg border border-[color:var(--club-border-soft)] bg-muted/20 px-3 py-2 text-sm text-[color:var(--club-text-secondary)]">
            {renderCommentary(round.commentary)}
          </div>
        ) : null}

        {hasOrderPrice ? (
          <div className="mt-3">
            <button
              type="button"
              aria-expanded={chartExpanded}
              onClick={() => setChartExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-[color:var(--club-text-primary)] transition-colors"
            >
              Price history
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform duration-200 ${chartExpanded ? 'rotate-180' : ''}`}
              />
            </button>
            {chartExpanded ? (
              <div className="mt-2">
                <PredictionPriceChart
                  tokenId={round.targetTokenId}
                  orderPrice={Number(round.orderPrice)}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
