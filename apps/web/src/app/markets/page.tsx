'use client';

import { newOrdersEnabled, ordersPausedMessage } from '@/lib/order-availability';
import Link from 'next/link';
import { useState } from 'react';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Skeleton,
} from '@prediction-club/ui';
import { ClubListError } from '@/components/club-list-error';
import { Header } from '@/components/header';
import { MarketCard } from '@/components/markets/market-card';
import { MarketDetailsPanel } from '@/components/markets/market-details-panel';
import { MarketCardSkeleton, MarketDetailsSkeleton } from '@/components/markets/market-skeletons';
import { getMarketIdentifier, getMarketTitle } from '@/components/markets/market-utils';
import { useClubs, useMarketsCatalog, type MarketItem } from '@/hooks';

function buildPredictHref(clubSlug: string, market: MarketItem) {
  const params = new URLSearchParams();
  if (market.slug) params.set('marketSlug', market.slug);
  if (market.id !== undefined && market.id !== null) params.set('marketId', String(market.id));
  if (market.conditionId) params.set('conditionId', market.conditionId);
  params.set('marketTitle', getMarketTitle(market));
  return `/clubs/${clubSlug}/predict?${params.toString()}`;
}

export default function MarketsPage() {
  const { query, setQuery, submitSearch, clearSearch, submittedQuery, markets, isLoading, error } =
    useMarketsCatalog();
  const { clubs, isLoading: isClubsLoading, error: clubsError, refresh: retryClubs } = useClubs();
  const [selectedMarketId, setSelectedMarketId] = useState<string | null>(null);

  const selectedMarket =
    markets.find((item) => getMarketIdentifier(item) === selectedMarketId) ?? markets[0] ?? null;

  return (
    <>
      <Header />

      <main className="container space-y-5 py-5 sm:py-7">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold sm:text-3xl">Explore markets</h1>
          <p className="text-muted-foreground">
            Find a question on Polymarket and pick a club to make a prediction.
          </p>
        </div>
        <form
          className="grid grid-cols-2 gap-2 sm:grid-cols-[1fr_auto_auto]"
          onSubmit={(event) => {
            event.preventDefault();
            submitSearch();
          }}
        >
          <Input
            aria-label="Search markets"
            className="col-span-2 sm:col-span-1"
            value={query}
            placeholder="Search markets"
            onChange={(event) => setQuery(event.target.value)}
          />
          <Button type="submit">Search</Button>
          <Button type="button" variant="outline" onClick={clearSearch}>
            Reset
          </Button>
        </form>

        <section className="grid gap-5 md:grid-cols-[minmax(0,1.3fr)_minmax(300px,1fr)]">
          <div className="min-w-0 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h2 className="min-w-0 break-words text-xl font-bold">
                {submittedQuery ? `Search results for “${submittedQuery}”` : 'Open markets'}
              </h2>
              <span className="shrink-0 text-[13px] text-muted-foreground">
                {markets.length} {markets.length === 1 ? 'market' : 'markets'}
              </span>
            </div>

            {isLoading ? (
              <div className="grid gap-3">
                <MarketCardSkeleton />
                <MarketCardSkeleton />
                <MarketCardSkeleton />
              </div>
            ) : error ? (
              <Card>
                <CardContent className="py-8 text-center text-muted-foreground">
                  {error}
                </CardContent>
              </Card>
            ) : markets.length === 0 ? (
              <Card>
                <CardContent className="py-8 text-center text-muted-foreground">
                  No markets found. Try a different search term.
                </CardContent>
              </Card>
            ) : (
              <div className="grid gap-3">
                {markets.map((market) => {
                  const marketId = getMarketIdentifier(market);
                  return (
                    <MarketCard
                      key={marketId}
                      market={market}
                      selected={market === selectedMarket}
                      onSelect={(item) => setSelectedMarketId(getMarketIdentifier(item))}
                    />
                  );
                })}
              </div>
            )}
          </div>

          <div className="min-w-0 space-y-4 md:sticky md:top-5 md:max-h-[calc(100vh-2.5rem)] md:self-start md:overflow-y-auto md:pr-1">
            {isLoading ? (
              <MarketDetailsSkeleton />
            ) : (
              <MarketDetailsPanel
                market={selectedMarket}
                emptyLabel="Select a market to see prices and outcomes."
              />
            )}

            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-lg">Use in club</CardTitle>
                <CardDescription>
                  Choose a club to start a prediction on this market.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {!selectedMarket ? (
                  <p className="text-sm text-muted-foreground">Choose a market first.</p>
                ) : isClubsLoading ? (
                  <div aria-busy="true" className="space-y-2">
                    <Skeleton className="h-14 w-full" />
                    <Skeleton className="h-14 w-full" />
                  </div>
                ) : clubsError ? (
                  <ClubListError error={clubsError} retry={retryClubs} next="/markets" />
                ) : clubs.length === 0 ? (
                  <div className="space-y-3 rounded-md border border-dashed p-4">
                    <p className="text-sm text-muted-foreground">
                      You need a club before you can create a prediction.
                    </p>
                    <Button asChild>
                      <Link href="/clubs">Create or join a club</Link>
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {clubs.slice(0, 6).map((club) => (
                      <div
                        key={club.id}
                        className="flex flex-wrap items-center justify-between gap-2 border-t pt-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium">{club.name}</p>
                          <p className="truncate text-xs text-muted-foreground">{club.slug}</p>
                        </div>
                        {newOrdersEnabled ? (
                          <Button
                            asChild
                            size="sm"
                            className="max-w-full whitespace-normal py-2 text-left [overflow-wrap:anywhere]"
                          >
                            <Link href={buildPredictHref(club.slug, selectedMarket)}>
                              Use in {club.name}
                            </Link>
                          </Button>
                        ) : (
                          <span title={ordersPausedMessage} className="max-w-full">
                            <Button
                              disabled
                              size="sm"
                              className="max-w-full whitespace-normal py-2 text-left [overflow-wrap:anywhere]"
                              aria-describedby="orders-paused"
                            >
                              Use in {club.name}
                            </Button>
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </section>
      </main>
    </>
  );
}
