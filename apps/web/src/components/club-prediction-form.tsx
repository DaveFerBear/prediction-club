'use client';

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { formatUnits } from 'viem';
import { walletPusd } from '@/lib/club-setup';
import { stakeBudget } from '@/lib/stake-budget';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Card,
  CardContent,
  Input,
  Skeleton,
  Slider,
} from '@prediction-club/ui';
import { useCreatePrediction } from '@/hooks/use-create-prediction';
import { usePolymarketMarketData } from '@/hooks/use-polymarket-market-data';
import { useMarketDetails, useMarketSearch, useClubSetupStatus, type ClubDetail } from '@/hooks';
import type { MarketItem } from '@/hooks/use-market-search';
import { MarketCard } from '@/components/markets/market-card';
import { MarketDetailsPanel } from '@/components/markets/market-details-panel';
import {
  formatMarketUrl,
  formatOutcomePrice,
  getMarketKey,
  getMarketOutcomes,
  getMarketTitle,
  getMarketUrl,
} from '@/components/markets/market-utils';

type PredictionFormState = {
  tag: 'idle' | 'submitting' | 'error';
  selectedEvent: MarketItem | null;
  selectedMarket: MarketItem | null;
  selectedOutcome: string | null;
  betAmount: string;
  message: string | null;
};

type PredictionFormAction =
  | { type: 'selectEvent'; event: MarketItem | null }
  | { type: 'selectMarket'; market: MarketItem | null }
  | { type: 'selectOutcome'; outcome: string | null }
  | { type: 'setBetAmount'; amount: string }
  | { type: 'clearMessage' }
  | { type: 'submitStart' }
  | { type: 'submitError'; message: string };

const initialState: PredictionFormState = {
  tag: 'idle',
  selectedEvent: null,
  selectedMarket: null,
  selectedOutcome: null,
  betAmount: '',
  message: null,
};

function predictionFormReducer(
  state: PredictionFormState,
  action: PredictionFormAction
): PredictionFormState {
  switch (action.type) {
    case 'selectEvent':
      return {
        ...state,
        selectedEvent: action.event,
        selectedMarket: null,
        selectedOutcome: null,
      };
    case 'selectMarket':
      return {
        ...state,
        selectedMarket: action.market,
        selectedOutcome: null,
      };
    case 'selectOutcome':
      return {
        ...state,
        selectedOutcome: action.outcome,
      };
    case 'setBetAmount':
      return {
        ...state,
        betAmount: action.amount,
      };
    case 'clearMessage':
      return {
        ...state,
        tag: 'idle',
        message: null,
      };
    case 'submitStart':
      return {
        ...state,
        tag: 'submitting',
        message: null,
      };
    case 'submitError':
      return {
        ...state,
        tag: 'error',
        message: action.message,
      };
    default:
      return state;
  }
}

const stakeErrors = {
  unavailable: 'We couldn’t check your club wallet balance.',
  invalid: 'Enter a pUSD amount with up to six decimal places.',
  minimum: 'The minimum is 1 pUSD per member.',
  insufficient: 'Your club wallet doesn’t hold enough pUSD.',
};

function getEventTitle(event: MarketItem | null) {
  if (!event) return 'Event';
  return event.question || event.title || event.subtitle || event.slug || 'Event';
}

function getConditionId(market: MarketItem | null) {
  return market?.conditionId?.trim() || '';
}

function getMarketId(market: MarketItem | null) {
  if (!market) return '';
  const value = market.id ?? market.eventId;
  return value !== undefined ? String(value) : '';
}

function getMarketSlug(market: MarketItem | null) {
  return market?.slug?.trim() || '';
}

function getOutcomeTokenId(market: MarketItem | null, outcome: string | null) {
  if (!market || !outcome) return null;
  const outcomes = Array.isArray(market.outcomes) ? market.outcomes : [];
  const tokenIds = Array.isArray(market.clobTokenIds) ? market.clobTokenIds : [];
  const index = outcomes.findIndex((entry) => entry === outcome);
  if (index < 0) return null;
  return tokenIds[index] ?? null;
}

function OutcomeDetails({ outcome, tokenId }: { outcome: string; tokenId?: string }) {
  const { data, error, isLoading } = usePolymarketMarketData(tokenId);

  const formatPrice = (value: unknown) => {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (typeof value === 'object' && value && 'price' in value) {
      const priceValue = (value as { price?: string | number }).price;
      return priceValue !== undefined ? String(priceValue) : '—';
    }
    return '—';
  };

  if (!tokenId) {
    return (
      <div className="rounded-md border p-3 text-sm text-muted-foreground">
        Missing token id for {outcome}.
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="rounded-md border p-3 text-sm text-muted-foreground">
        Loading {outcome} market data...
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="rounded-md border p-3 text-sm text-muted-foreground">
        Market data unavailable for {outcome}.
      </div>
    );
  }

  const bids = data.orderbook.bids.slice(0, 5);
  const asks = data.orderbook.asks.slice(0, 5);

  return (
    <div className="rounded-md border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-4">
        <div className="font-medium">{outcome}</div>
        <div className="text-muted-foreground">Buy: {formatPrice(data.price.buy)}</div>
        <div className="text-muted-foreground">Sell: {formatPrice(data.price.sell)}</div>
        <div className="text-muted-foreground">Mid: {formatPrice(data.price.midpoint)}</div>
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <div>
          <div className="text-xs font-semibold text-muted-foreground">Bids (top 5)</div>
          <div className="mt-2 space-y-1">
            {bids.length === 0 ? (
              <div className="text-xs text-muted-foreground">No bids.</div>
            ) : (
              bids.map((bid, idx) => (
                <div key={`bid-${idx}`} className="flex justify-between text-xs">
                  <span>{bid.price}</span>
                  <span className="text-muted-foreground">{bid.size}</span>
                </div>
              ))
            )}
          </div>
        </div>
        <div>
          <div className="text-xs font-semibold text-muted-foreground">Asks (top 5)</div>
          <div className="mt-2 space-y-1">
            {asks.length === 0 ? (
              <div className="text-xs text-muted-foreground">No asks.</div>
            ) : (
              asks.map((ask, idx) => (
                <div key={`ask-${idx}`} className="flex justify-between text-xs">
                  <span>{ask.price}</span>
                  <span className="text-muted-foreground">{ask.size}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function ClubPredictionForm({
  club,
  clubSlug,
  viewerId,
  prefillMarket,
}: {
  club: ClubDetail;
  clubSlug: string;
  viewerId: string | null;
  prefillMarket?: {
    marketSlug?: string;
    marketId?: string;
    conditionId?: string;
    outcome?: string;
    title?: string;
  };
}) {
  const router = useRouter();
  const [state, dispatch] = useReducer(predictionFormReducer, initialState);
  const [accordionValue, setAccordionValue] = useState<'event' | 'market' | 'winner' | 'bet' | ''>(
    'event'
  );
  const [loadingMarketKey, setLoadingMarketKey] = useState<string | null>(null);
  const [prefillResolvedMarket, setPrefillResolvedMarket] = useState<MarketItem | null>(null);
  const [prefillLoading, setPrefillLoading] = useState(false);
  const [prefillError, setPrefillError] = useState<string | null>(null);
  const [commentary, setCommentary] = useState('');
  const appliedPrefillKeyRef = useRef<string | null>(null);
  const { createPrediction } = useCreatePrediction(clubSlug);
  const { fetchMarketDetails } = useMarketDetails();
  const { query, setQuery, searching, error, results, runSearch } = useMarketSearch();
  const members = club.members ?? [];
  const membership = members.find((member) => member.user.id === viewerId);
  const isAdmin = membership?.role === 'ADMIN';
  const { wallet: clubWallet, status: setupStatus } = useClubSetupStatus({
    slug: clubSlug,
    isMember: !!membership,
  });
  const isWalletLoading = setupStatus === 'loading';
  const rawBalance = setupStatus === 'unavailable' ? null : (clubWallet?.pUsdBalance ?? null);
  const walletBalance = walletPusd(rawBalance);
  const budget = stakeBudget(rawBalance, state.betAmount);
  const commitAmount = budget.micros?.toString();

  const outcomes = useMemo(
    () =>
      Array.isArray(state.selectedMarket?.outcomes) ? (state.selectedMarket?.outcomes ?? []) : [],
    [state.selectedMarket]
  );
  const clobTokenIds = useMemo(
    () =>
      Array.isArray(state.selectedMarket?.clobTokenIds)
        ? (state.selectedMarket?.clobTokenIds ?? [])
        : [],
    [state.selectedMarket]
  );
  const outcomeDetails = outcomes.map((outcome, index) => ({
    outcome,
    tokenId: clobTokenIds[index],
  }));
  const availableMarkets = useMemo(
    () => (Array.isArray(state.selectedEvent?.markets) ? (state.selectedEvent?.markets ?? []) : []),
    [state.selectedEvent]
  );
  const eventResults = useMemo(
    () => results.filter((item) => Array.isArray(item.markets) && item.markets.length > 0),
    [results]
  );
  const prefillLookupKey = useMemo(
    () => prefillMarket?.marketSlug?.trim() || prefillMarket?.marketId?.trim() || '',
    [prefillMarket?.marketId, prefillMarket?.marketSlug]
  );

  useEffect(() => {
    if (!prefillLookupKey) {
      setPrefillResolvedMarket(null);
      setPrefillError(null);
      setPrefillLoading(false);
      return;
    }

    let cancelled = false;
    setPrefillLoading(true);
    setPrefillError(null);

    const marketSeed: MarketItem = {
      slug: prefillMarket?.marketSlug,
      id: prefillMarket?.marketId,
      conditionId: prefillMarket?.conditionId,
      title: prefillMarket?.title,
    };

    fetchMarketDetails(marketSeed)
      .then((market) => {
        if (cancelled) return;
        setPrefillResolvedMarket(market ?? marketSeed);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPrefillResolvedMarket(marketSeed);
        setPrefillError(error instanceof Error ? error.message : 'Failed to load prefilled market');
      })
      .finally(() => {
        if (!cancelled) {
          setPrefillLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    fetchMarketDetails,
    prefillLookupKey,
    prefillMarket?.conditionId,
    prefillMarket?.marketId,
    prefillMarket?.marketSlug,
    prefillMarket?.title,
  ]);

  useEffect(() => {
    if (!prefillResolvedMarket || !prefillLookupKey) return;
    if (appliedPrefillKeyRef.current === prefillLookupKey) return;
    if (state.selectedMarket) return;

    dispatch({ type: 'selectMarket', market: prefillResolvedMarket });

    const nextOutcomes = getMarketOutcomes(prefillResolvedMarket).map((item) => item.outcome);
    const requestedOutcome = prefillMarket?.outcome?.trim();
    if (requestedOutcome && nextOutcomes.includes(requestedOutcome)) {
      dispatch({ type: 'selectOutcome', outcome: requestedOutcome });
      setAccordionValue('bet');
    } else {
      setAccordionValue('winner');
    }
    appliedPrefillKeyRef.current = prefillLookupKey;
  }, [prefillLookupKey, prefillMarket?.outcome, prefillResolvedMarket, state.selectedMarket]);

  const canOpenSection = useCallback(
    (value: string | undefined) => {
      if (!value) return false;
      if (value === 'market' && !state.selectedEvent) return false;
      if (value === 'winner' && !state.selectedMarket) return false;
      if (value === 'bet' && !state.selectedOutcome) return false;
      return true;
    },
    [state.selectedEvent, state.selectedMarket, state.selectedOutcome]
  );

  const handleAccordionChange = useCallback(
    (value: string) => {
      if (!value) {
        setAccordionValue('');
        return;
      }
      if (!canOpenSection(value)) return;
      setAccordionValue(value as 'event' | 'market' | 'winner' | 'bet');
    },
    [canOpenSection]
  );

  const handleSelectEvent = useCallback((event: MarketItem) => {
    dispatch({ type: 'selectEvent', event });
    setAccordionValue('market');
  }, []);

  const handleSelectMarket = useCallback(
    async (market: MarketItem) => {
      const key = getMarketKey(market);
      setLoadingMarketKey(key);
      try {
        const details = await fetchMarketDetails(market);
        dispatch({ type: 'selectMarket', market: details ?? market });
      } catch {
        dispatch({ type: 'selectMarket', market });
      } finally {
        setLoadingMarketKey(null);
        setAccordionValue('winner');
      }
    },
    [fetchMarketDetails]
  );

  const canSubmit =
    isAdmin &&
    setupStatus === 'ready' &&
    !!commitAmount &&
    state.tag !== 'submitting' &&
    !!state.selectedMarket &&
    !!state.selectedOutcome;
  const canPickMarket = !!state.selectedEvent;
  const canPickWinner = !!state.selectedMarket;
  const canPickBet = !!state.selectedOutcome;
  const submit = useCallback(async () => {
    dispatch({ type: 'clearMessage' });

    if (!isAdmin) {
      dispatch({ type: 'submitError', message: 'Only club admins can create predictions.' });
      return;
    }

    if (!state.selectedMarket) {
      dispatch({ type: 'submitError', message: 'Select a market.' });
      return;
    }

    if (!state.selectedOutcome) {
      dispatch({ type: 'submitError', message: 'Pick a winning outcome.' });
      return;
    }

    if (!commitAmount || !canSubmit) return;

    if (members.length === 0) {
      dispatch({ type: 'submitError', message: 'No active members found.' });
      return;
    }

    dispatch({ type: 'submitStart' });

    try {
      const marketTitle = `${getMarketTitle(state.selectedMarket)} — ${state.selectedOutcome}`;
      const conditionId = getConditionId(state.selectedMarket);
      const marketId = getMarketId(state.selectedMarket);
      const marketSlug = getMarketSlug(state.selectedMarket);
      const marketEndAt =
        typeof state.selectedMarket.endDate === 'string' && state.selectedMarket.endDate.length > 0
          ? state.selectedMarket.endDate
          : undefined;
      const tokenId = getOutcomeTokenId(state.selectedMarket, state.selectedOutcome);

      if (!conditionId) {
        dispatch({ type: 'submitError', message: 'Missing condition ID for market.' });
        return;
      }

      if (!marketId) {
        dispatch({ type: 'submitError', message: 'Missing market ID.' });
        return;
      }

      if (!marketSlug) {
        dispatch({ type: 'submitError', message: 'Missing market slug.' });
        return;
      }

      if (!tokenId) {
        dispatch({ type: 'submitError', message: 'Missing market token id for outcome.' });
        return;
      }
      const response = await createPrediction({
        conditionId,
        marketId,
        marketSlug,
        marketTitle,
        marketEndAt,
        commentary: commentary.trim() || undefined,
        commitAmount,
        targetTokenId: tokenId,
        targetOutcome: state.selectedOutcome ?? '',
      });

      if (response?.success) {
        router.push(`/clubs/${clubSlug}`);
        return;
      }

      dispatch({ type: 'submitError', message: 'Failed to create prediction.' });
    } catch (err) {
      dispatch({
        type: 'submitError',
        message: err instanceof Error ? err.message : 'Failed to create prediction.',
      });
    }
  }, [
    clubSlug,
    createPrediction,
    isAdmin,
    members,
    router,
    commentary,
    commitAmount,
    canSubmit,
    state.selectedMarket,
    state.selectedOutcome,
  ]);

  return (
    <div className="space-y-4">
      {!isAdmin && (
        <div className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          Only club admins can create predictions.
        </div>
      )}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        className="space-y-4"
      >
        {state.tag === 'error' && state.message && (
          <p className="text-sm text-destructive">{state.message}</p>
        )}
        {prefillLookupKey ? (
          <div className="break-words rounded-md border bg-background px-3 py-2 text-sm">
            {prefillLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-3 w-1/2" />
                <Skeleton className="h-4 w-3/4" />
              </div>
            ) : (
              <>
                <p className="text-xs text-muted-foreground">Prefilled market</p>
                <p className="font-medium">
                  {state.selectedMarket
                    ? getMarketTitle(state.selectedMarket)
                    : prefillResolvedMarket
                      ? getMarketTitle(prefillResolvedMarket)
                      : prefillMarket?.title || prefillLookupKey}
                </p>
              </>
            )}
          </div>
        ) : null}
        <Accordion
          type="single"
          collapsible
          value={accordionValue}
          onValueChange={handleAccordionChange}
        >
          <AccordionItem value="event">
            <AccordionTrigger className="min-h-11 min-w-0 justify-start gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-3 text-left font-semibold">
                <span>Select event</span>
                <span className="ml-auto min-w-0 break-words text-right text-xs font-normal text-muted-foreground">
                  {state.selectedEvent ? getEventTitle(state.selectedEvent) : 'Pick an event'}
                </span>
              </div>
            </AccordionTrigger>
            <AccordionContent>
              <div className="space-y-4">
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        runSearch();
                      }
                    }}
                    placeholder="Search Polymarket events"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={searching || !query.trim()}
                    onClick={() => runSearch()}
                  >
                    {searching ? 'Searching...' : 'Search'}
                  </Button>
                </div>

                {error && <p className="text-sm text-destructive">{error}</p>}
                {prefillError && <p className="text-sm text-muted-foreground">{prefillError}</p>}

                {searching && (
                  <div className="space-y-2 rounded-lg border bg-background p-2">
                    <Skeleton className="h-20 w-full" />
                    <Skeleton className="h-20 w-full" />
                  </div>
                )}

                {!searching && eventResults.length > 0 && (
                  <div className="max-h-96 overflow-y-auto rounded-lg border bg-background p-2">
                    <div className="space-y-2">
                      {eventResults.map((eventItem) => {
                        const key = getMarketKey(eventItem);
                        const isSelected =
                          state.selectedEvent && getMarketKey(state.selectedEvent) === key;
                        const url = getMarketUrl(eventItem);
                        return (
                          <button
                            key={key}
                            type="button"
                            className={`w-full rounded-md border bg-background p-3 text-left transition-colors hover:bg-muted ${
                              isSelected ? 'border-brand ring-1 ring-brand/30' : 'border-border'
                            }`}
                            onClick={() => handleSelectEvent(eventItem)}
                          >
                            <div className="flex items-start gap-4">
                              <div className="min-w-0 flex-1">
                                <div className="flex items-start justify-between gap-4">
                                  <div className="min-w-0">
                                    <div className="truncate text-sm font-semibold">
                                      {getEventTitle(eventItem)}
                                    </div>
                                    {url ? (
                                      <a
                                        href={url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="mt-1 block truncate text-xs text-muted-foreground underline decoration-transparent hover:decoration-current"
                                        onClick={(event) => event.stopPropagation()}
                                      >
                                        {formatMarketUrl(url)}
                                      </a>
                                    ) : (
                                      <div className="mt-1 text-xs italic text-muted-foreground">
                                        No link
                                      </div>
                                    )}
                                  </div>
                                  <div className="text-xs font-medium text-muted-foreground">
                                    {(eventItem.markets ?? []).length} markets
                                  </div>
                                </div>
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {eventResults.length === 0 && query.trim() && !searching && !error && (
                  <Card>
                    <CardContent className="py-6 text-center text-sm text-muted-foreground">
                      No events found.
                    </CardContent>
                  </Card>
                )}
              </div>
            </AccordionContent>
          </AccordionItem>
          <AccordionItem value="market">
            <AccordionTrigger
              className={`min-h-11 min-w-0 justify-start gap-3 ${!canPickMarket ? 'opacity-50 cursor-not-allowed' : ''}`}
              disabled={!canPickMarket}
            >
              <div className="flex min-w-0 flex-1 items-center gap-3 text-left font-semibold">
                <span>Pick market</span>
                <span className="ml-auto min-w-0 break-words text-right text-xs font-normal text-muted-foreground">
                  {state.selectedMarket ? getMarketTitle(state.selectedMarket) : 'Choose a market'}
                </span>
              </div>
            </AccordionTrigger>
            <AccordionContent className={!canPickMarket ? 'opacity-50' : ''}>
              {!state.selectedEvent && (
                <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
                  Select an event to see available markets.
                </div>
              )}
              {state.selectedEvent && availableMarkets.length === 0 && (
                <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
                  No markets found for this event.
                </div>
              )}
              {state.selectedEvent && availableMarkets.length > 0 && (
                <div className="space-y-4">
                  <div className="grid gap-2 md:grid-cols-2">
                    {availableMarkets.map((market) => {
                      const key = getMarketKey(market);
                      const isSelected = Boolean(
                        state.selectedMarket && getMarketKey(state.selectedMarket) === key
                      );
                      return (
                        <div key={key} className="relative">
                          <MarketCard
                            market={market}
                            selected={isSelected}
                            onSelect={() => handleSelectMarket(market)}
                          />
                          {loadingMarketKey === key ? (
                            <div className="pointer-events-none absolute inset-0 rounded-lg bg-background/70" />
                          ) : null}
                          {loadingMarketKey === key ? (
                            <span className="pointer-events-none absolute right-3 top-3 text-xs text-muted-foreground">
                              Loading...
                            </span>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                  <MarketDetailsPanel
                    market={state.selectedMarket}
                    emptyLabel="Choose a market to preview details before selecting an outcome."
                  />
                </div>
              )}
            </AccordionContent>
          </AccordionItem>
          <AccordionItem value="winner">
            <AccordionTrigger
              className={`min-h-11 min-w-0 justify-start gap-3 ${!canPickWinner ? 'opacity-50 cursor-not-allowed' : ''}`}
              disabled={!canPickWinner}
            >
              <div className="flex min-w-0 flex-1 items-center gap-3 text-left font-semibold">
                <span>Pick winner</span>
                <span className="ml-auto min-w-0 break-words text-right text-xs font-normal text-muted-foreground">
                  {state.selectedOutcome ?? 'Choose an outcome'}
                </span>
              </div>
            </AccordionTrigger>
            <AccordionContent className={!canPickWinner ? 'opacity-50' : ''}>
              {!state.selectedMarket && (
                <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
                  Pick a market to view outcomes.
                </div>
              )}
              {state.selectedMarket && outcomes.length === 0 && (
                <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
                  No outcomes available for this market.
                </div>
              )}
              {state.selectedMarket && outcomes.length > 0 && (
                <div className="space-y-4">
                  <div className="flex flex-wrap gap-2">
                    {outcomes.map((outcome, index) => {
                      const displayPrice = Array.isArray(state.selectedMarket?.outcomePrices)
                        ? state.selectedMarket?.outcomePrices?.[index]
                        : undefined;
                      return (
                        <Button
                          key={outcome}
                          type="button"
                          variant={state.selectedOutcome === outcome ? 'default' : 'outline'}
                          onClick={() => {
                            dispatch({ type: 'selectOutcome', outcome });
                            setAccordionValue('bet');
                          }}
                          className="max-w-full gap-2 whitespace-normal [overflow-wrap:anywhere]"
                        >
                          <span>{outcome}</span>
                          {displayPrice && (
                            <span className="text-xs opacity-80">
                              {formatOutcomePrice(String(displayPrice))}
                            </span>
                          )}
                        </Button>
                      );
                    })}
                  </div>
                  <div className="rounded-lg border bg-background p-2">
                    <div className="grid gap-3">
                      {outcomeDetails.map((detail) => (
                        <OutcomeDetails
                          key={detail.outcome}
                          outcome={detail.outcome}
                          tokenId={detail.tokenId}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </AccordionContent>
          </AccordionItem>
          <AccordionItem value="bet">
            <AccordionTrigger
              className={`min-h-11 min-w-0 justify-start gap-3 ${!canPickBet ? 'opacity-50 cursor-not-allowed' : ''}`}
              disabled={!canPickBet}
            >
              <div className="flex min-w-0 flex-1 items-center gap-3 text-left font-semibold">
                <span>Amount per member</span>
                <span className="ml-auto min-w-0 break-words text-right text-xs font-normal text-muted-foreground">
                  {state.betAmount.trim() ? `${state.betAmount} pUSD` : 'Enter amount'}
                </span>
              </div>
            </AccordionTrigger>
            <AccordionContent className={!canPickBet ? 'opacity-50' : ''}>
              {!state.selectedOutcome && (
                <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
                  Pick a winner to continue.
                </div>
              )}
              {state.selectedOutcome && (
                <div className="space-y-3">
                  <div className="space-y-2">
                    <label className="text-sm font-medium" htmlFor="prediction-amount">
                      Amount per member (pUSD)
                    </label>
                    <div className="space-y-3">
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                        <div className="flex-1 space-y-2">
                          <Slider
                            min={100}
                            max={Math.max(100, budget.maxCents)}
                            step={1}
                            value={[budget.sliderCents]}
                            disabled={budget.maxCents < 100 || isWalletLoading}
                            onValueChange={(value) => {
                              dispatch({
                                type: 'setBetAmount',
                                amount: ((value[0] ?? 100) / 100).toFixed(2),
                              });
                            }}
                          />
                          <div className="flex items-center justify-between text-xs text-muted-foreground">
                            <span>1 pUSD minimum</span>
                            <span>
                              {isWalletLoading
                                ? 'Checking wallet...'
                                : walletBalance === null
                                  ? 'Wallet balance unavailable'
                                  : `Your wallet holds ${formatUnits(walletBalance, 6)} pUSD`}
                            </span>
                          </div>
                          {!isWalletLoading && budget.micros !== null && (
                            <div className="text-xs text-muted-foreground">
                              Uses {budget.percent.toFixed(1)}% of your pUSD balance ·{' '}
                              {formatUnits(budget.micros * BigInt(members.length), 6)} pUSD total
                              across {members.length} {members.length === 1 ? 'member' : 'members'}
                            </div>
                          )}
                        </div>
                        <div className="w-full sm:w-36">
                          <Input
                            id="prediction-amount"
                            inputMode="decimal"
                            value={state.betAmount}
                            onChange={(e) =>
                              dispatch({ type: 'setBetAmount', amount: e.target.value })
                            }
                            placeholder="e.g. 250"
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                  <div className="space-y-2">
                    <label className="text-sm font-medium" htmlFor="prediction-commentary">
                      Why this pick? (optional)
                    </label>
                    <textarea
                      aria-describedby="prediction-visibility"
                      id="prediction-commentary"
                      value={commentary}
                      onChange={(event) => setCommentary(event.target.value)}
                      placeholder="Why this market and outcome?"
                      className="min-h-[96px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    />
                    <p id="prediction-visibility" className="text-xs text-muted-foreground">
                      {club.isPublic
                        ? 'Anyone can read your explanation.'
                        : 'Club members can read this. It becomes public if the club goes public.'}
                    </p>
                  </div>
                  {isAdmin && !isWalletLoading && setupStatus !== 'ready' ? (
                    <p className="text-sm text-muted-foreground">
                      {setupStatus === 'fund'
                        ? stakeErrors.insufficient
                        : setupStatus === 'unavailable'
                          ? stakeErrors.unavailable
                          : 'Check your wallet setup on the club page before placing a prediction.'}
                    </p>
                  ) : isAdmin && !isWalletLoading && state.betAmount.trim() && budget.error ? (
                    <p className="text-sm text-muted-foreground">{stakeErrors[budget.error]}</p>
                  ) : null}
                  <Button type="submit" className="w-full" disabled={!canSubmit}>
                    {state.tag === 'submitting' ? 'Placing…' : 'Place prediction'}
                  </Button>
                </div>
              )}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </form>
    </div>
  );
}
