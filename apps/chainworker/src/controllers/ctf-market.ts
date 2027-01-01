import {
  POLYMARKET_CONTRACTS as contracts,
  v2OutcomeIndex,
} from '@prediction-club/shared/polymarket-contracts';
import type { Hex } from 'viem';

type CtfToken = { tokenId: string; outcome: string; winner: boolean };

export type CtfMarket = {
  conditionId: Hex;
  protocol: 'v1' | 'v2';
  takerBaseFee: number | null;
  negRisk: boolean;
  closed: boolean;
  acceptingOrders: boolean;
  tokens: CtfToken[];
  winner: CtfToken | null;
  split?: true;
  resolvedAt: Date | null;
};

// Use the same spenders for on-chain approvals and the exchange's cached allowances.
export function collateralSpenders(market: CtfMarket) {
  if (market.protocol === 'v2') return [contracts.exchangeV3];
  return market.negRisk
    ? [contracts.negRiskExchange, contracts.negRiskAdapter]
    : [contracts.exchange];
}

// Even Protocol V2 market IDs can be padded to 32 bytes. Verify the version
// separately before using the CTF exchange, token IDs or redemption adapters.
export function assertCtfCondition(conditionId: string): asserts conditionId is Hex {
  if (!/^0x[0-9a-f]{64}$/i.test(conditionId)) {
    throw new Error('Only 32-byte CTF conditions are supported');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseToken(value: unknown): CtfToken {
  if (
    !isRecord(value) ||
    typeof value.token_id !== 'string' ||
    !/^[1-9]\d{0,77}$/.test(value.token_id) ||
    BigInt(value.token_id) >= 1n << 256n ||
    typeof value.outcome !== 'string' ||
    !value.outcome.trim() ||
    typeof value.winner !== 'boolean'
  ) {
    throw new Error('Invalid CLOB outcome token');
  }
  return { tokenId: value.token_id, outcome: value.outcome.trim(), winner: value.winner };
}

export function parseCtfMarket(
  conditionId: string,
  value: unknown,
  operation: 'buy' | 'settle'
): CtfMarket {
  assertCtfCondition(conditionId);
  if (!isRecord(value) || value.error) {
    throw new Error('Expected a CTF market from CLOB');
  }
  // Historical CTF records may predate the version field. Never sign based
  // on a missing or unfamiliar market version.
  if (
    value.version !== 'v1' &&
    value.version !== 'v2' &&
    !(operation === 'settle' && value.version === undefined)
  ) {
    throw new Error('Expected a CTF market from CLOB');
  }
  if (
    typeof value.condition_id !== 'string' ||
    value.condition_id.toLowerCase() !== conditionId.toLowerCase()
  ) {
    throw new Error('CLOB market condition does not match the round');
  }
  if (
    !Array.isArray(value.tokens) ||
    value.tokens.length !== 2 ||
    typeof value.neg_risk !== 'boolean' ||
    typeof value.closed !== 'boolean' ||
    typeof value.accepting_orders !== 'boolean'
  ) {
    throw new Error('Expected a binary CTF market with explicit trading and risk status');
  }
  const tokens = value.tokens.map(parseToken);
  const protocol = value.version ?? 'v1';
  const indices = tokens.map(({ tokenId }) => v2OutcomeIndex(conditionId, tokenId));
  if (protocol === 'v2') {
    // Only binary and negative-risk modules are supported by the redemption path.
    const moduleId = conditionId.slice(2, 4);
    if (
      (moduleId !== '01' && moduleId !== '02') ||
      (moduleId === '02') !== value.neg_risk ||
      indices[0] !== 0 ||
      indices[1] !== 1
    ) {
      throw new Error('Invalid V2 position IDs or unsupported module');
    }
  } else if (indices.some((index) => index !== null)) {
    throw new Error('Refusing to treat a V2 position as a CTF token');
  }
  if (
    tokens[0].tokenId === tokens[1].tokenId ||
    tokens[0].outcome.toLowerCase() === tokens[1].outcome.toLowerCase()
  ) {
    throw new Error('Conflicting CLOB outcome tokens');
  }
  const winners = tokens.filter((token) => token.winner);
  const split = value.is_50_50_outcome === true;
  if (
    winners.length > 1 ||
    tokens.some((t) => t.outcome === '50/50') ||
    (value.is_50_50_outcome != null && typeof value.is_50_50_outcome !== 'boolean') ||
    (split &&
      (operation !== 'settle' ||
        !value.version ||
        !value.closed ||
        value.accepting_orders ||
        winners.length !== 0))
  ) {
    throw new Error('Ambiguous CLOB outcome');
  }
  const disputed = [
    value.status,
    value.resolutionStatus,
    value.resolution_status,
    value.umaResolutionStatus,
    value.uma_resolution_status,
  ].some((status) => typeof status === 'string' && /disput|propos/i.test(status));
  // A closed book or a 0/1 price is not evidence of a finalized payout.
  const final = value.closed && !value.accepting_orders && !disputed;
  const winner = final ? (winners[0] ?? null) : null;
  const date = value.resolved_at ?? value.resolvedAt ?? value.resolutionDate;
  const resolvedAt = typeof date === 'string' ? new Date(date) : null;
  return {
    conditionId,
    protocol,
    takerBaseFee: typeof value.taker_base_fee === 'number' ? value.taker_base_fee : null,
    negRisk: value.neg_risk,
    closed: value.closed,
    acceptingOrders: value.accepting_orders,
    tokens,
    winner,
    ...(final && split ? { split: true as const } : {}),
    resolvedAt:
      final && (winner || split) && resolvedAt && Number.isFinite(resolvedAt.getTime())
        ? resolvedAt
        : null,
  };
}

export function assertCtfOutcome(tokens: CtfToken[], tokenId: string, outcome: string) {
  const token = tokens.find((candidate) => candidate.tokenId === tokenId);
  if (!token || token.outcome.toLowerCase() !== outcome.trim().toLowerCase()) {
    throw new Error('Round token and outcome do not match the CLOB market');
  }
}
