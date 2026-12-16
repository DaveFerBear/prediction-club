import { ClobClient } from '@polymarket/clob-client-v2';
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
const cache = new Map<string, CacheEntry>();

/**
 * Batch-fetch midpoint prices for a set of Polymarket token IDs.
 *
 * - Deduplicates input token IDs.
 * - Returns cached values within the TTL window.
 * - Uses Promise.allSettled so partial failures don't block the rest.
 * - Returns an empty map on total failure (graceful degradation).
 */
export async function fetchMidpointPrices(tokenIds: string[]): Promise<Map<string, string>> {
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
  const settled = await Promise.allSettled(
    uncached.map(async (tokenId) => {
      const midpoint = await clobClient.getMidpoint(tokenId);
      return { tokenId, midpoint };
    })
  );

  let failures = 0;
  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      failures += 1;
      console.warn('[polymarket-prices] CLOB getMidpoint failed:', outcome.reason);
      continue;
    }
    const { tokenId, midpoint: raw } = outcome.value;
    const midpoint = readPrice(raw, 'mid');
    if (midpoint === null) continue;
    cache.set(tokenId, { midpoint, fetchedAt: now });
    result.set(tokenId, midpoint);
  }
  if (failures > 0) {
    console.warn(`[polymarket-prices] ${failures}/${uncached.length} midpoint fetches failed`);
  }

  return result;
}
