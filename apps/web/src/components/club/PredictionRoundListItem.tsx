'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { type ReactNode, useState } from 'react';
import { formatUsdAmount } from '@prediction-club/shared';
import { Badge, cn, Skeleton } from '@prediction-club/ui';
import { ArrowRight, ArrowUpRight, Check, ChevronDown, X } from 'lucide-react';
import type { PredictionRound } from '@/hooks';
import type { HomePick } from '@/hooks/use-home-data';
import { usePolymarketMarketData } from '@/hooks';
import { predictionCopy } from '@/lib/prediction-copy';
import { predictionLabel } from '@/lib/prediction-labels';

const PredictionPriceChart = dynamic(
  () => import('./PredictionPriceChart').then((module) => module.PredictionPriceChart),
  { loading: () => <Skeleton aria-busy="true" className="h-48 rounded-lg" /> }
);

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

function PredictionReturn({ round }: { round: PredictionRound }) {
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
    <span className={isPositive ? 'text-success' : 'text-destructive'}>
      {round.status === 'COMMITTED' ? 'Estimated return' : 'Return'} {isPositive ? '+' : ''}
      {returnPct.toFixed(1)}%
    </span>
  );
}

function renderCommentary(markdown: string): ReactNode[] {
  const lines = markdown.split('\n');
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
        <h4 key={`h-${nodes.length}`} className="mb-1 text-sm font-semibold text-foreground">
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

function commentaryParts(commentary: string | null) {
  const text = commentary?.trim().replace(/\r\n/g, '\n') ?? '';
  // Keep user-authored notes intact. Only split the standard run-agent footer.
  const agent = /^### Agent Commentary\n\n([\s\S]+?)\n\n(- Query: .+\n- Model: .+)$/.exec(text);
  return { reasoning: agent?.[1] ?? text, metadata: agent?.[2] };
}

function ResultBadge({
  label,
  settled,
}: {
  label: ReturnType<typeof predictionLabel>;
  settled: boolean;
}) {
  const won = label.variant === 'success';
  const lost = label.variant === 'destructive';
  const status = settled && won ? 'Correct' : settled && lost ? 'Incorrect' : label.text;

  return (
    <Badge
      variant={won ? 'success' : lost ? 'warning' : 'secondary'}
      className="gap-1 leading-[18px]"
    >
      {won && <Check aria-hidden size={13} strokeWidth={2.5} />}
      {lost && <X aria-hidden size={13} strokeWidth={2.5} />}
      {status}
    </Badge>
  );
}

function MarketDetails({
  round,
  metadata,
  detail,
  explanation,
}: PredictionRoundListItemProps & {
  metadata?: string;
  detail?: string;
  explanation: string | null;
}) {
  const [chartExpanded, setChartExpanded] = useState(false);
  return (
    <details className="disclosure">
      <summary>{round.outcome ? 'How the result was decided' : 'Prediction details'}</summary>
      <div className="space-y-3 pb-3 text-[13px] text-muted-foreground">
        <div>
          {explanation ? (
            <p>{explanation}</p>
          ) : round.outcome ? (
            <p>
              Polymarket reported <strong className="text-foreground">{round.outcome}</strong>. The
              club picked {round.targetOutcome}.
            </p>
          ) : null}
          {detail && <p>{detail}</p>}
          <a
            href={`https://polymarket.com/market/${round.marketSlug}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex max-w-full items-start gap-1 font-medium text-brand hover:underline"
          >
            <span className="min-w-0">{round.marketTitle || 'View market on Polymarket'}</span>
            <ArrowUpRight aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
          </a>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
          <span>Total stake ${formatUsdAmount(round.stakeTotal)}</span>
          <span>
            {round._count.members} {round._count.members === 1 ? 'participant' : 'participants'}
          </span>
          <PredictionReturn round={round} />
        </div>
        {metadata && renderCommentary(metadata)}
        {round.orderPrice != null && (
          <button
            type="button"
            aria-expanded={chartExpanded}
            onClick={() => setChartExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 py-1 font-semibold text-foreground hover:text-brand"
          >
            Price history
            <ChevronDown
              aria-hidden
              className={`h-3.5 w-3.5 transition-transform ${chartExpanded ? 'rotate-180' : ''}`}
            />
          </button>
        )}
        {chartExpanded && round.orderPrice != null && (
          <PredictionPriceChart
            tokenId={round.targetTokenId}
            orderPrice={Number(round.orderPrice)}
          />
        )}
      </div>
    </details>
  );
}

export function PredictionRoundListItem({
  round,
  previewHref,
}: { round: PredictionRound; previewHref?: never } | { round: HomePick; previewHref: string }) {
  const { question, answer, explanation } = predictionCopy(round);
  const label = predictionLabel(round);
  const { reasoning, metadata } = commentaryParts(round.commentary);
  const preview = previewHref !== undefined;
  return (
    <article
      className={cn(
        'rounded-lg border bg-muted [overflow-wrap:anywhere]',
        preview
          ? 'flex flex-1 flex-col px-3.5 pt-3'
          : 'px-4 pb-1 pt-[15px] max-[410px]:px-[13px] max-[410px]:pb-0.5 max-[410px]:pt-3'
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs text-muted-foreground">
        <span>
          Club pick ·{' '}
          <time dateTime={round.createdAt}>
            {new Date(round.createdAt).toLocaleDateString(undefined, {
              month: 'short',
              day: 'numeric',
              year: 'numeric',
            })}
          </time>
        </span>
        <ResultBadge label={label} settled={round.status === 'SETTLED'} />
      </div>
      <h3
        className={
          preview
            ? 'mb-1.5 mt-2 text-lg leading-tight sm:line-clamp-3'
            : 'mb-[9px] mt-[13px] text-xl leading-tight max-[410px]:text-lg max-[410px]:leading-tight'
        }
      >
        {question}
      </h3>
      <div className={cn('max-w-prose', preview ? 'mb-2' : 'mb-[13px]')}>
        <p className={cn('text-[15px] font-[650] text-brand', preview && 'sm:truncate')}>
          {answer}
        </p>
        {reasoning && (
          <div
            className={cn(
              'mt-[5px] text-muted-foreground',
              preview
                ? 'line-clamp-3 leading-5 [@media(max-height:680px)]:line-clamp-2'
                : 'leading-normal'
            )}
          >
            {renderCommentary(reasoning)}
          </div>
        )}
      </div>
      {preview ? (
        <Link
          href={previewHref}
          prefetch={false}
          className="mt-auto flex min-h-11 items-center justify-between border-t text-[13px] font-semibold hover:text-brand"
        >
          See the full pick <ArrowRight aria-hidden size={16} />
        </Link>
      ) : (
        <MarketDetails
          round={round}
          metadata={metadata}
          detail={label.detail}
          explanation={explanation}
        />
      )}
    </article>
  );
}
