import { formatUsdAmount } from '@prediction-club/shared';

export function dollars(value: string | bigint, signed = false) {
  const raw = BigInt(value);
  const abs = raw < 0n ? -raw : raw;
  const sign = raw < 0n ? '−' : signed && raw > 0n ? '+' : '';
  if (abs > 0n && abs < 10_000n) return sign + '<$0.01';
  return sign + '$' + formatUsdAmount(abs + 5_000n);
}

export function count(value: number) {
  return value.toLocaleString('en-US');
}

export function pnlColor(value: string) {
  return BigInt(value) > 0n ? 'text-success' : BigInt(value) < 0n ? 'text-destructive' : '';
}

export function timeAgo(time: number, now: number) {
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}
