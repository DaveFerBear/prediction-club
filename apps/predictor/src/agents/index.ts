import { z } from 'zod';
import type { SourcePost, MarketSnapshot } from '@prediction-club/shared/predictions';
import { reasons, research, validation } from './prompts';
import { AgentError, runSession, type AgentContext } from './session';

export { AgentError, type AgentContext };
export type AgentInput = SourcePost & { guidance?: string };
export type Proposal = {
  postId: string;
  market: MarketSnapshot;
  outcome: string;
  forecast: string;
  kind: 'direct' | 'inferred';
  basis: string;
};
export type Review = {
  decision: 'direct' | 'inferred' | 'reject';
  reason: string;
  explanation: string;
};

const number = z.number().int().positive();
const id = z.string().regex(/^[1-9]\d{0,29}$/);
const short = z.string().trim().min(1).max(1000);
const match = z.object({
  market_id: id,
  outcome: z.string().min(1).max(200),
  forecast: short.max(500),
  kind: z.enum(['direct', 'inferred']),
  basis: short,
});
const decisions = z.object({
  decisions: z.array(z.object({ post: number, matches: z.array(match), reason: z.string() })),
});
const reviews = z.object({
  reviews: z.array(
    z.object({
      case: number,
      decision: z.enum(['direct', 'inferred', 'reject']),
      reason_code: z.enum(reasons),
      explanation: short,
    })
  ),
});

function evidence({ source, text, quote, guidance }: AgentInput) {
  return {
    postId: source.postId,
    author: source.handle,
    utc: source.postedAt,
    text,
    quote,
    guidance,
  };
}

function toolExecutor(posts: AgentInput[], ctx: AgentContext) {
  return async (tool: 'find_markets' | 'read_rules', args: unknown, signal: AbortSignal) => {
    const search = tool === 'find_markets';
    const requests = search
      ? z.object({ searches: z.array(z.object({ post: number, query: short })) }).parse(args)
          .searches
      : z.object({ contracts: z.array(z.object({ post: number, market_id: id })) }).parse(args)
          .contracts;
    const results: unknown[] = [];
    let bytes = 2;
    for (const req of requests.slice(0, 60)) {
      signal.throwIfAborted();
      const { post } = req;
      const row = posts[post - 1];
      if (!row) {
        results.push({ post, error: 'Invalid post number' });
        continue;
      }
      const at = row.source.postedAt;
      let result;
      if ('query' in req) {
        const q = req.query.slice(0, 140);
        const markets = await ctx.search(q, at);
        result = {
          post,
          q,
          id_title_end: markets
            .slice(0, 10)
            .map((m) => [m.id, m.question.slice(0, 240), m.end, m.eventId ?? null]),
        };
      } else {
        const market = await ctx.read(req.market_id, at);
        if (market && market.id !== req.market_id) throw new AgentError('Market ID mismatch');
        result = { post, market };
      }
      bytes += Buffer.byteLength(JSON.stringify(result)) + 1;
      if (bytes > 95_000) {
        results.push({ error: 'Result too large. Request remaining entries in smaller batches.' });
        return results;
      }
      results.push(result);
    }
    if (requests.length > 60) results.push({ error: 'Only first 60 requests processed' });
    return results;
  };
}

export async function discover(posts: AgentInput[], ctx: AgentContext): Promise<Proposal[]> {
  if (!posts.length) return [];
  if (posts.length > 20) throw new AgentError('Research batch too large');
  const input = posts.map((row, index) => ({ post: index + 1, ...evidence(row) }));
  const { answer, calls } = await runSession(ctx, {
    ...research,
    input,
    execute: toolExecutor(posts, ctx),
  });
  const parsed = decisions.safeParse(answer);
  if (!parsed.success) throw new AgentError('Invalid research response');
  const rows = parsed.data.decisions.sort((a, b) => a.post - b.post);
  if (rows.length !== posts.length || rows.some((r, i) => r.post !== i + 1)) {
    throw new AgentError('Missing or duplicate post decision');
  }

  // Only snapshots we actually showed Sol for this post can progress to Astra.
  // Keep the exact rules even if a session restarts or the live market changes.
  const offered = new Map<string, string | null>();
  const read = new Map<string, MarketSnapshot>();
  for (const call of calls) {
    for (const item of JSON.parse(call.output)) {
      if (call.name === 'find_markets') {
        for (const [marketId, , , eventId] of item.id_title_end ?? [])
          offered.set(item.post + ':' + marketId, eventId ?? null);
      } else if (item.market) {
        read.set(item.post + ':' + item.market.id, item.market);
      }
    }
  }
  const proposals: Proposal[] = [];
  for (const row of rows) {
    const postId = posts[row.post - 1].source.postId;
    if (!row.matches.length) ctx.log('no_match', { postId, reason: row.reason.slice(0, 300) });
    for (const { market_id: marketId, ...m } of row.matches) {
      const key = row.post + ':' + marketId;
      const market = read.get(key);
      const eventId = offered.get(key);
      const duplicate = row.matches.filter((x) => x.market_id === marketId).length > 1;
      if (eventId === undefined || !market || !market.outcomes.includes(m.outcome) || duplicate) {
        ctx.log('invalid_proposal', {
          postId,
          marketId,
          reason: duplicate ? 'duplicate' : 'unverified_contract_or_outcome',
        });
        continue;
      }
      // Gamma's market-detail response can omit the parent event shown in search.
      if (eventId && !market.eventId) market.eventId = eventId;
      proposals.push({ postId, market, ...m });
    }
  }
  return proposals;
}

export async function validate(
  proposals: Proposal[],
  posts: AgentInput[],
  ctx: AgentContext
): Promise<Review[]> {
  if (!proposals.length) return [];
  if (proposals.length > 18 || new Set(proposals.map((p) => p.postId)).size !== proposals.length)
    throw new AgentError('Invalid review batch');
  const input = proposals.map((p, i) => {
    const row = posts.find((post) => post.source.postId === p.postId);
    if (!row || !p.market.outcomes.includes(p.outcome))
      throw new AgentError('Missing source or outcome');
    return {
      case: i + 1,
      ...evidence(row),
      contract: p.market,
      proposed_side: p.outcome,
      forecast: p.forecast,
      hypothesis: p.basis,
    };
  });
  const { answer } = await runSession(ctx, { ...validation, input });
  const parsed = reviews.safeParse(answer);
  if (!parsed.success) throw new AgentError('Invalid validation response');
  const rows = parsed.data.reviews.sort((a, b) => a.case - b.case);
  if (rows.length !== proposals.length || rows.some((r, i) => r.case !== i + 1)) {
    throw new AgentError('Missing or duplicate validation case');
  }
  return rows.map(({ decision, reason_code: reason, explanation }) => {
    if (
      (decision === 'direct') !== (reason === 'aligned') ||
      (decision === 'inferred') !== (reason === 'grounded_proxy')
    ) {
      throw new AgentError('Inconsistent validation decision');
    }
    return { decision, reason, explanation };
  });
}
