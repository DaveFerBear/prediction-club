import { ClobClient, Side } from '@polymarket/clob-client-v2';
import { POLYMARKET_CHAIN_ID, POLYMARKET_CLOB_URL } from './polymarket';

type CacheEntry = {
  midpoint: string;
  fetchedAt: number;
};

export function createMarketDataClient() {
  return new ClobClient({ host: POLYMARKET_CLOB_URL, chain: POLYMARKET_CHAIN_ID });
}

export function readPrice(value: unknown, field: 'mid' | 'price') {
  const price =
    value && typeof value === 'object' && field in value
      ? (value as Record<string, unknown>)[field]
      : value;
  if (typeof price !== 'string' && typeof price !== 'number') return null;
  const numeric = Number(price);
  return String(price).trim() && numeric >= 0 && numeric <= 1 ? String(price) : null;
}

const CACHE_TTL_MS = 30_000;
const PRICE_BATCH_SIZE = 100;
const cache = new Map<string, CacheEntry>();

async function loadPrices(client: ClobClient, ids: string[]): Promise<Record<string, unknown>> {
  if (ids.length === 1) return { [ids[0]]: await client.getMidpoint(ids[0]) };
  // BookParams requires a side, though midpoint prices are side-independent.
  return client.getMidpoints(ids.map((token_id) => ({ token_id, side: Side.BUY })));
}

/**
 * Batch-fetch midpoint prices for a set of Polymarket token IDs.
 *
 * - Deduplicates input token IDs.
 * - Returns cached values within the TTL window.
 * - Uses Promise.allSettled so partial failures don't block the rest.
 * - Returns an empty map on total failure (graceful degradation).
 */
export async function fetchMidpointPrices(
  tokenIds: string[],
  mode: 'single' | 'batch' = 'single'
): Promise<Map<string, string>> {
  const now = Date.now();
  const unique = [...new Set(tokenIds)];
  const result = new Map<string, string>();
  const uncached: string[] = [];

  for (const id of unique) {
    const entry = cache.get(id);
    if (entry && now - entry.fetchedAt < CACHE_TTL_MS) {
      result.set(id, entry.midpoint);
    } else {
      uncached.push(id);
    }
  }

  if (uncached.length === 0) return result;

  const clobClient = createMarketDataClient();
  const batches: string[][] = [];
  const batchSize = mode === 'batch' ? PRICE_BATCH_SIZE : 1;
  for (let i = 0; i < uncached.length; i += batchSize) {
    batches.push(uncached.slice(i, i + batchSize));
  }
  const settled = await Promise.allSettled(batches.map((ids) => loadPrices(clobClient, ids)));

  let failures = 0;
  for (const [i, outcome] of settled.entries()) {
    if (outcome.status === 'rejected' || outcome.value?.error) {
      failures += batches[i].length;
      continue;
    }
    for (const tokenId of batches[i]) {
      const midpoint = readPrice(outcome.value?.[tokenId], 'mid');
      if (midpoint === null) continue;
      cache.set(tokenId, { midpoint, fetchedAt: now });
      result.set(tokenId, midpoint);
    }
  }
  if (failures > 0) {
    console.warn(`[polymarket-prices] ${failures}/${uncached.length} midpoint fetches failed`);
  }

  return result;
}
