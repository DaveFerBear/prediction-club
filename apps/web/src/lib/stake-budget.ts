import { formatUsdAmount } from '@prediction-club/shared';
import { parseUnits } from 'viem';

// parseUnits rounds excess decimal places. Reject them before signing or reserving funds.
export function parsePusd(text: string): bigint | null {
  const amount = text.trim();
  return /^\d{1,72}(\.\d{1,6})?$/.test(amount) ? parseUnits(amount, 6) : null;
}

export function stakeBudget(rawBalance: string | null, input: string) {
  const balance = rawBalance && /^\d+$/.test(rawBalance) ? BigInt(rawBalance) : null;
  const amount = parsePusd(input);
  const error: 'unavailable' | 'invalid' | 'minimum' | 'insufficient' | null =
    balance === null
      ? 'unavailable'
      : amount === null
        ? 'invalid'
        : amount < 1_000_000n
          ? 'minimum'
          : amount > balance
            ? 'insufficient'
            : null;

  // Only the slider is limited to whole cents. Text entry keeps all six places.
  const maxCents = Number((balance ?? 0n) / 10_000n);
  return {
    error,
    micros: error ? null : amount,
    display: balance === null ? '—' : formatUsdAmount(balance),
    maxCents,
    sliderCents: Math.max(100, Math.min(maxCents, Number((amount ?? 0n) / 10_000n))),
    percent: !error && balance ? (Number(amount) / Number(balance)) * 100 : 0,
  };
}
