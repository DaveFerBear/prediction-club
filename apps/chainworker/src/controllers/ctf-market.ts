import type { Hex } from 'viem';

type CtfToken = { tokenId: string; outcome: string; winner: boolean };

export type CtfMarket = {
  conditionId: Hex;
  negRisk: boolean;
  closed: boolean;
  acceptingOrders: boolean;
  tokens: CtfToken[];
  winner: CtfToken | null;
  resolvedAt: Date | null;
};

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
    !/^\d+$/.test(value.token_id) ||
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
  if (value.version !== 'v1' && !(operation === 'settle' && value.version === undefined)) {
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
  if (
    tokens[0].tokenId === tokens[1].tokenId ||
    tokens[0].outcome.toLowerCase() === tokens[1].outcome.toLowerCase()
  ) {
    throw new Error('Conflicting CLOB outcome tokens');
  }
  const winners = tokens.filter((token) => token.winner);
  if (winners.length > 1 || value.is_50_50_outcome === true) {
    throw new Error('Split CLOB outcomes require manual review');
  }
  const disputed = [value.status, value.umaResolutionStatus, value.uma_resolution_status].some(
    (status) => typeof status === 'string' && /disput|propos/i.test(status)
  );
  // A closed book or a 0/1 price is not evidence of a finalized payout.
  const winner = value.closed && !value.accepting_orders && !disputed ? (winners[0] ?? null) : null;
  const date = value.resolved_at ?? value.resolvedAt ?? value.resolutionDate;
  const resolvedAt = typeof date === 'string' ? new Date(date) : null;
  return {
    conditionId,
    negRisk: value.neg_risk,
    closed: value.closed,
    acceptingOrders: value.accepting_orders,
    tokens,
    winner,
    resolvedAt: winner && resolvedAt && Number.isFinite(resolvedAt.getTime()) ? resolvedAt : null,
  };
}

export function assertCtfOutcome(tokens: CtfToken[], tokenId: string, outcome: string) {
  const token = tokens.find((candidate) => candidate.tokenId === tokenId);
  if (!token || token.outcome.toLowerCase() !== outcome.trim().toLowerCase()) {
    throw new Error('Round token and outcome do not match the CLOB market');
  }
}
