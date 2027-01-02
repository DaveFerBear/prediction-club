import { v2OutcomeIndex } from '@prediction-club/shared/polymarket-contracts';

const GAMMA_BASE_URL = 'https://gamma-api.polymarket.com';

export type MarketProtocol = 'v1' | 'v2';

export interface ListMarketsInput {
  limit?: number;
  offset?: number;
  active?: boolean;
  closed?: boolean;
  order?: string;
  ascending?: boolean;
  slug?: string;
  id?: string | number;
  endDateMin?: string;
  endDateMax?: string;
  version?: MarketProtocol;
}

export interface PublicSearchInput {
  q: string;
  page?: number;
  limitPerType?: number;
  keepClosedMarkets?: number;
  sort?: string;
  ascending?: boolean;
  type?: string;
  eventsStatus?: string;
  eventsTag?: string;
  presets?: string[];
}

type GammaParamValue = string | number | boolean | string[];

async function fetchGamma<T>(path: string, params?: Record<string, GammaParamValue>) {
  const url = new URL(path, GAMMA_BASE_URL);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (Array.isArray(value)) {
        value.forEach((entry) => url.searchParams.append(key, String(entry)));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }

  const response = await fetch(url.toString(), {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Gamma API error (${response.status}): ${text}`);
  }

  return (await response.json()) as T;
}

// CLOB V2 supports legacy CTF markets. Protocol V2 markets use a different
// exchange, position ledger and redeemer, even when clobTokenIds are present.
export function isCtfMarket(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && 'version' in value && value.version === 'v1';
}

function stringList(raw: unknown): string[] {
  try {
    const values = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(values) && values.every((v) => typeof v === 'string') ? values : [];
  } catch {
    return [];
  }
}

// Legacy markets may also carry positionIds. A V2 order must use the two
// positions derived from this condition, in the same order as the outcomes.
export function v2MarketAssets(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const market = value as Record<string, unknown>;
  const { conditionId, positionIds, endDate } = market;
  if (
    market.version !== 'v2' ||
    market.active !== true ||
    market.closed !== false ||
    market.acceptingOrders !== true ||
    market.resolutionStatus !== 'active' ||
    typeof conditionId !== 'string' ||
    !/^0x0[12]/i.test(conditionId) ||
    !Array.isArray(positionIds) ||
    positionIds.length !== 2 ||
    v2OutcomeIndex(conditionId, positionIds[0]) !== 0 ||
    v2OutcomeIndex(conditionId, positionIds[1]) !== 1 ||
    typeof endDate !== 'string' ||
    !Number.isFinite(Date.parse(endDate))
  )
    return null;
  if (market.clobTokenIds != null) {
    const mirrored = stringList(market.clobTokenIds);
    if (mirrored.length !== 2 || mirrored.some((id, i) => id !== positionIds[i])) return null;
  }
  const outcomes = stringList(market.outcomes);
  if (
    outcomes.length !== 2 ||
    outcomes.some((label) => !label || label.trim() !== label) ||
    outcomes[0].toLowerCase() === outcomes[1].toLowerCase()
  )
    return null;
  return { conditionId, outcomes, assetIds: positionIds as string[] };
}

export function matchesScheduledOrder(
  value: unknown,
  protocol: MarketProtocol,
  input: {
    conditionId: string;
    marketId: string;
    marketSlug: string;
    marketEndAt?: string;
    targetTokenId: string;
    targetOutcome: string;
  },
  maxHours: number
) {
  if (!value || typeof value !== 'object') return false;
  const market = value as Record<string, unknown>;
  const end = typeof market.endDate === 'string' ? Date.parse(market.endDate) : NaN;
  const now = Date.now();
  if (
    String(market.id) !== input.marketId ||
    market.slug !== input.marketSlug ||
    end !== Date.parse(input.marketEndAt ?? '') ||
    end <= now + 120_000 ||
    end > now + maxHours * 3_600_000
  )
    return false;
  if (protocol === 'v1') return matchesCtfOrder(market, input);
  if (protocol !== 'v2') return false;
  const assets = v2MarketAssets(market);
  if (!assets) return false;
  const index = assets.outcomes.indexOf(input.targetOutcome);
  return (
    index >= 0 &&
    assets.assetIds[index] === input.targetTokenId &&
    assets.conditionId.toLowerCase() === input.conditionId.toLowerCase()
  );
}

export function matchesCtfOrder(
  market: unknown,
  input: { conditionId: string; targetTokenId: string; targetOutcome: string }
) {
  if (!isCtfMarket(market) || market.closed !== false || market.acceptingOrders !== true)
    return false;
  if (
    typeof market.conditionId !== 'string' ||
    market.conditionId.toLowerCase() !== input.conditionId.toLowerCase()
  )
    return false;
  const outcomes = stringList(market.outcomes);
  const tokens = stringList(market.clobTokenIds);
  const index = outcomes.indexOf(input.targetOutcome);
  return (
    outcomes.length === 2 &&
    tokens.length === 2 &&
    index >= 0 &&
    /^\d+$/.test(input.targetTokenId) &&
    tokens[index] === input.targetTokenId
  );
}

export class GammaController {
  static async getMarket(id: string) {
    if (!/^\d+$/.test(id)) return null;
    return fetchGamma<unknown>(`/markets/${id}`);
  }

  /**
   * List markets from Gamma API.
   */
  static async listMarkets(input: ListMarketsInput = {}) {
    const {
      limit = 50,
      offset = 0,
      active = true,
      closed = false,
      order,
      ascending,
      slug,
      id,
      endDateMin,
      endDateMax,
      version,
    } = input;
    const params: Record<string, string | number | boolean> = {
      limit,
      offset,
      closed,
      active,
    };
    if (order) {
      params.order = order;
    }
    if (typeof ascending === 'boolean') params.ascending = ascending;
    if (slug) {
      params.slug = slug;
    }
    if (id !== undefined) {
      params.id = id;
    }
    if (endDateMin) {
      params.end_date_min = endDateMin;
    }
    if (endDateMax) {
      params.end_date_max = endDateMax;
    }
    if (version) params.version = version;

    return fetchGamma<unknown[]>('/markets', params);
  }

  /**
   * Public search across events/tags/profiles.
   */
  static async publicSearch(input: PublicSearchInput) {
    const {
      q,
      page = 1,
      limitPerType = 20,
      keepClosedMarkets = 0,
      sort = 'volume_24hr',
      ascending,
      type = 'events',
      eventsStatus = 'active',
      eventsTag,
      presets = ['EventsTitle', 'Events'],
    } = input;
    const params: Record<string, GammaParamValue> = {
      q,
      page,
      limit_per_type: limitPerType,
      keep_closed_markets: keepClosedMarkets,
      search_tags: false,
      search_profiles: false,
      type,
      events_status: eventsStatus,
      sort,
      presets,
    };
    if (eventsTag) {
      params.events_tag = eventsTag;
    }
    if (typeof ascending === 'boolean') {
      params.ascending = ascending;
    }

    const result = await fetchGamma<{
      events?: Array<{ markets?: unknown[] }>;
      tags?: unknown[];
      profiles?: unknown[];
      pagination?: unknown;
    }>('/public-search', params);
    const events = (result.events ?? [])
      .map((event) => ({ ...event, markets: (event.markets ?? []).filter(isCtfMarket) }))
      .filter((event) => event.markets.length > 0);
    return { ...result, events };
  }
}
