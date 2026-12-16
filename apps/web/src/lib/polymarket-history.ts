import { z } from 'zod';

const historyPage = z.object({
  data: z.array(z.object({ timestamp: z.number(), price: z.number() })),
  pagination: z.object({ next_cursor: z.string().nullable().optional() }).optional(),
});

export type PriceHistoryPoint = { t: number; p: number };

export async function fetchPriceHistory(tokenId: string, interval = 'max', fidelity?: number) {
  const url = new URL('https://data-api.polymarket.com/v2/prices-history');
  url.searchParams.set('token_id', tokenId);
  url.searchParams.set('interval', interval);
  // Let the API choose the default bucket. Fine buckets truncate 'max' to 30 days.
  if (fidelity) url.searchParams.set('bucket_seconds', String(fidelity * 60));

  const history: PriceHistoryPoint[] = [];
  const cursors = new Set<string>();
  for (;;) {
    const response = await fetch(url.toString(), { next: { revalidate: 60 } });
    if (!response.ok) throw new Error(`Polymarket price history failed (${response.status})`);
    const page = historyPage.parse(await response.json());
    for (const point of page.data) history.push({ t: point.timestamp, p: point.price });
    const cursor = page.pagination?.next_cursor;
    if (!cursor) return history;
    if (cursors.has(cursor)) throw new Error('Repeated price history cursor');
    cursors.add(cursor);
    url.searchParams.set('cursor', cursor);
  }
}
