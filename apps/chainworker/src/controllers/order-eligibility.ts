import type { PendingRound } from '../types/chainworker-db';

export class OrderEligibilityError extends Error {
  constructor(reason: 'blocked' | 'unknown') {
    super(
      reason === 'blocked'
        ? 'Polymarket restricts new orders in this location'
        : 'Unable to verify Polymarket order eligibility'
    );
  }
}

// Check this worker's egress independently of the requesting user. Never log
// the endpoint response (it contains the caller's IP) or cache an allow decision.
export async function assertWorkerCanBuy() {
  let result: unknown;
  try {
    const response = await fetch('https://polymarket.com/api/geoblock', {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new OrderEligibilityError('unknown');
    result = await response.json();
  } catch {
    throw new OrderEligibilityError('unknown');
  }
  if (!result || typeof result !== 'object' || !('blocked' in result) || 'error' in result) {
    throw new OrderEligibilityError('unknown');
  }
  if (result.blocked === true) throw new OrderEligibilityError('blocked');
  if (
    result.blocked !== false ||
    !('country' in result) ||
    typeof result.country !== 'string' ||
    !/^[A-Z]{2}$/.test(result.country)
  ) {
    throw new OrderEligibilityError('unknown');
  }
  // https://docs.polymarket.com/api-reference/geoblock — these Canadian
  // provinces are close-only even if the endpoint reports a conflicting allow.
  if (result.country === 'CA') {
    if (
      !('region' in result) ||
      typeof result.region !== 'string' ||
      !/^[A-Z]{2}$/.test(result.region)
    ) {
      throw new OrderEligibilityError('unknown');
    }
    if (['BC', 'ON', 'AB', 'QC'].includes(result.region))
      throw new OrderEligibilityError('blocked');
  }
}

export async function listEligibleRounds(
  mode: 'settlement-only' | 'full',
  list: () => Promise<PendingRound[]>
) {
  if (mode === 'settlement-only') return [];
  await assertWorkerCanBuy();
  return list();
}
