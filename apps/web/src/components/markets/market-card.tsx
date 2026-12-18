'use client';

import Link from 'next/link';
import { ArrowUpRight } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
} from '@prediction-club/ui';
import type { MarketItem } from '@/hooks/use-market-search';
import {
  formatCompactNumber,
  formatMarketUrl,
  formatOutcomePrice,
  getMarketDescription,
  getMarketImage,
  getMarketOutcomes,
  getMarketStatus,
  getMarketTitle,
  getMarketUrl,
} from './market-utils';

type MarketCardProps = {
  market: MarketItem;
  selected?: boolean;
  onSelect?: (market: MarketItem) => void;
  actionLabel?: string;
  onAction?: (market: MarketItem) => void;
  actionHref?: string;
  className?: string;
};

export function MarketCard({
  market,
  selected = false,
  onSelect,
  actionLabel,
  onAction,
  actionHref,
  className,
}: MarketCardProps) {
  const status = getMarketStatus(market);
  const image = getMarketImage(market);
  const title = getMarketTitle(market);
  const description = getMarketDescription(market);
  const outcomes = getMarketOutcomes(market).slice(0, 3);
  const marketUrl = getMarketUrl(market);
  const isInteractive = Boolean(onSelect);

  const handleSelect = () => {
    if (!onSelect) return;
    onSelect(market);
  };

  return (
    <Card
      role={isInteractive ? 'button' : undefined}
      tabIndex={isInteractive ? 0 : undefined}
      onClick={isInteractive ? handleSelect : undefined}
      onKeyDown={
        isInteractive
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                handleSelect();
              }
            }
          : undefined
      }
      className={cn(
        'min-w-0 break-words transition-colors',
        isInteractive &&
          'cursor-pointer hover:border-brand/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
        selected && 'border-brand/50 bg-muted',
        className
      )}
    >
      <CardHeader className="space-y-3 pb-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            {image ? (
              <img
                src={image}
                alt=""
                className="h-10 w-10 shrink-0 rounded-md border object-cover"
              />
            ) : null}
            <div className="min-w-0">
              <CardTitle className="line-clamp-2 text-lg leading-tight">{title}</CardTitle>
              {description ? (
                <CardDescription className="mt-1 line-clamp-2 text-xs">
                  {description}
                </CardDescription>
              ) : null}
            </div>
          </div>
          <Badge variant={status.variant}>{status.label}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 pt-0">
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
          <span>Volume {formatCompactNumber(market.volume)}</span>
          <span>Liquidity {formatCompactNumber(market.liquidity)}</span>
        </div>

        {outcomes.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {outcomes.map((item) => (
              <span
                key={item.outcome}
                className="max-w-full rounded-md bg-brand-soft px-2 py-1 text-[13px] font-semibold text-brand"
              >
                {item.outcome} {formatOutcomePrice(item.price)}
              </span>
            ))}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {actionLabel && onAction ? (
            <Button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onAction(market);
              }}
            >
              {actionLabel}
            </Button>
          ) : null}
          {actionLabel && actionHref ? (
            <Button asChild>
              <Link href={actionHref}>{actionLabel}</Link>
            </Button>
          ) : null}
          {marketUrl ? (
            <a
              href={marketUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => event.stopPropagation()}
              title={formatMarketUrl(marketUrl)}
              className="inline-flex items-center gap-1 text-[13px] font-semibold text-brand hover:underline"
            >
              View market <ArrowUpRight aria-hidden size={14} />
            </a>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
