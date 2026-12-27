import { marketSnapshot, type MarketSnapshot } from '@prediction-club/shared/predictions';
import { z } from 'zod';

const results = z.object({
  events: z
    .array(z.object({ id: z.string().optional(), markets: z.array(z.unknown()).nullish() }))
    .nullish(),
});

// Cache public reads for a single poll. Eligibility still depends on each post's time.
// A tool can only request Gamma public search and numeric market detail URLs.
export function marketTools(signal: AbortSignal) {
  const cache = new Map<string, Promise<unknown>>();

  function gamma(path: string) {
    const cached = cache.get(path);
    if (cached) return cached;
    const pending = (async () => {
      const response = await fetch('https://gamma-api.polymarket.com' + path, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        redirect: 'error',
      });
      if (response.status === 404 && path.startsWith('/markets/')) return null;
      if (!response.ok) throw new Error('Polymarket HTTP ' + response.status);
      return response.json() as Promise<unknown>;
    })();
    if (cache.size >= 50) cache.delete(cache.keys().next().value!);
    cache.set(path, pending);
    return pending;
  }

  return {
    async search(query: string, postedAt: string): Promise<MarketSnapshot[]> {
      const q = query.trim().slice(0, 140);
      if (!q) return [];
      const params = new URLSearchParams({
        q,
        events_status: 'active',
        limit_per_type: '10',
        keep_closed_markets: '0',
        search_profiles: 'false',
        search_tags: 'false',
      });
      const { events } = results.parse(await gamma('/public-search?' + params));
      const seen = new Set<string>();
      const best: MarketSnapshot[] = [];
      const rest: MarketSnapshot[] = [];
      for (const event of events ?? []) {
        let count = 0;
        for (const raw of event.markets ?? []) {
          const market = marketSnapshot(raw, postedAt);
          if (!market || seen.has(market.id)) continue;
          seen.add(market.id);
          market.eventId ??= event.id;
          // Limit nested deadlines from one event, as in the historical benchmark.
          (count++ < 4 ? best : rest).push(market);
          if (best.length === 10) return best;
        }
      }
      return best.concat(rest).slice(0, 10);
    },
    async read(id: string, postedAt: string) {
      if (!/^[1-9]\d{0,29}$/.test(id)) return null;
      const market = marketSnapshot(await gamma('/markets/' + id), postedAt);
      return market?.id === id ? market : null;
    },
  };
}
