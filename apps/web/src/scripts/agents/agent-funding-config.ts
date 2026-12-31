// pUSD, despite the historical USDC names. Only manual refills use the
// low-water mark and target. Automatic funding uses the order shortfall.
export const AGENT_TREASURY_MIN_USDC = '2.00';
export const AGENT_TREASURY_TARGET_USDC = '5.00';

// Shared by the manual and automatic paths. Amounts in pUSD base units.
export const treasuryLimits = {
  auto: 1_100_000n,
  manual: 5_000_000n,
  day: 20_000_000n,
  month: 300_000_000n,
} as const;

// Fail closed before signing if Polygon's maximum gas bill exceeds 0.05 POL.
const MAX_GAS_WEI = 50_000_000_000_000_000n;
export function tapGasLimitWei() {
  const override = process.env.AGENT_TAP_MAX_GAS_WEI;
  if (override === undefined) return MAX_GAS_WEI;
  if (!/^\d{1,17}$/.test(override) || BigInt(override) > MAX_GAS_WEI)
    throw new Error('Invalid tap gas limit');
  return BigInt(override);
}
