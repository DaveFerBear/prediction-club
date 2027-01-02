import { GammaController, type MarketProtocol } from '../../controllers/GammaController';

export type MarketCandidate = {
  conditionId: string;
  marketId: string;
  marketSlug: string;
  marketTitle: string;
  outcomes: string[];
  outcomePrices: string[];
  protocol: MarketProtocol;
  assetIds: string[];
  endDateIso: string | null;
  endDateMs: number | null;
  volume: number;
  liquidity: number;
  feesEnabled: boolean;
  query: string;
};

// Bound quote traffic and pass only executable outcomes to the model. The
// outcome, price and asset id must stay aligned even on a one-sided book.
export async function executableCandidates(
  candidates: MarketCandidate[],
  quote: typeof import('../../lib/order-fees').scheduledBuyPrices
) {
  const open: MarketCandidate[] = [];
  let unavailable = 0;
  const batchSize = 4;
  for (let i = 0; i < candidates.length && open.length < 8; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    const results = await Promise.allSettled(
      batch.map((m) =>
        quote(
          m.protocol,
          m.conditionId,
          m.outcomes.map((targetOutcome, index) => ({
            targetOutcome,
            targetTokenId: m.assetIds[index],
          }))
        )
      )
    );
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        unavailable++;
        return;
      }
      const m = batch[index];
      const sides = result.value.flatMap((price, i) => (price === null ? [] : [i]));
      if (!sides.length || !m.endDateMs || m.endDateMs <= Date.now() + 180_000) return;
      open.push({
        ...m,
        assetIds: sides.map((i) => m.assetIds[i]),
        outcomes: sides.map((i) => m.outcomes[i]),
        outcomePrices: sides.map((i) => String(result.value[i])),
      });
    });
  }
  return { open, unavailable };
}

// Gamma caps /markets at 100 rows even for a larger requested limit. Each
// query in the rotation searches the same window, so fetch each page once.
const pageSize = 100;
const maxPages = 12;

export function createAgentMarketWindow(
  hours: number,
  commitAmount: string,
  version: MarketProtocol = 'v1'
) {
  const start = Date.now();
  const end = start + hours * 3_600_000;
  const pages: unknown[][] = [];

  return async function search<T extends { conditionId: string; endDateMs: number | null }>(
    extract: (markets: unknown[]) => T[],
    excluded: ReadonlySet<string>,
    limit: number
  ) {
    const matches = new Map<string, T>();
    for (let page = 0; page < maxPages; page++) {
      const rows = (pages[page] ??= await GammaController.listMarkets({
        limit: pageSize,
        offset: page * pageSize,
        active: true,
        closed: false,
        version,
        ...(version === 'v2' && { order: 'volume24hr', ascending: false }),
        endDateMin: new Date(start).toISOString(),
        endDateMax: new Date(end).toISOString(),
      }));
      if (!Array.isArray(rows)) throw new Error('Invalid Gamma market list');
      // Keep the local protocol check even when the provider supports version filtering.
      const open = rows.filter((value) => {
        if (!value || typeof value !== 'object') return false;
        const row = value as Record<string, unknown>;
        return (
          row.version === version &&
          row.closed === false &&
          row.acceptingOrders === true &&
          !(commitAmount === '1000000' && row.feesEnabled === true)
        );
      });
      for (const candidate of extract(open)) {
        const { conditionId, endDateMs } = candidate;
        if (!endDateMs || endDateMs <= Date.now() || endDateMs > end) continue;
        if (excluded.has(conditionId) || matches.has(conditionId)) continue;
        matches.set(conditionId, candidate);
        if (matches.size === limit) break;
      }
      if (matches.size === limit || rows.length < pageSize) break;
    }
    return Array.from(matches.values());
  };
}

// Match whole words or phrases. Substrings such as "rates" in "Emirates",
// "NBA" in "Donbas" and "NFL" in "deconfliction" produced unrelated picks.
function words(value: unknown) {
  return typeof value === 'string'
    ? value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
    : '';
}

export function marketMatchesQuery(
  market: Record<string, unknown>,
  query: string,
  scheduledSlug?: string
) {
  const tags = Array.isArray(market.tags)
    ? market.tags.flatMap((tag) => [tag?.name, tag?.label, tag?.slug])
    : [];
  const categories = [market.category, market.subcategory, ...tags].map(words);
  const titles = [
    market.question,
    market.title,
    market.subtitle,
    market.slug,
    market.groupItemTitle,
    market.group_item_title,
  ].map(words);
  const topic = words(query);
  if (!topic) return false;
  const title = titles.join(' ');
  if (scheduledSlug === 'crypto-vol-swing' && !/\b(bitcoin|btc|ethereum|eth)\b/.test(title))
    return false;
  if (
    scheduledSlug === 'us-politics-daily' &&
    !/\b(u s|us|united states|america|american|trump|biden|white house|congress|senate|gop|democrats?|republicans?)\b/.test(
      title
    )
  )
    return false;
  if (
    scheduledSlug === 'daily-sports' &&
    topic !== 'sports' &&
    !marketMatchesQuery(market, 'sports')
  )
    return false;
  if (
    topic === 'ai' &&
    titles.some(
      (text) =>
        /\b(openai|chatgpt|anthropic|artificial intelligence|large language model)\b/.test(text) ||
        (/\b(gemini|claude|gpt)\b/.test(text) && /\b(models?|released?|benchmark)\b/.test(text))
    )
  )
    return true;
  if (topic === 'sports') {
    // A passing mention of sports in e.g. a court ruling is not a sporting event.
    return (
      !!words(market.sportsMarketType) ||
      categories.includes('sports') ||
      [...categories, ...titles].some((text) =>
        /\b(nba|nfl|mlb|soccer|ufc|boxing|champions league)\b/.test(text)
      )
    );
  }
  // Descriptions often mention unrelated events as resolution exceptions.
  // Scheduled orders require a topical title or category.
  const subjects = [...categories, ...titles];
  if (!scheduledSlug) subjects.push(words(market.description));
  return subjects.some((text) => (' ' + text + ' ').includes(' ' + topic + ' '));
}
