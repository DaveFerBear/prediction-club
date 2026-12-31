export const agentOwnerEmail = 'predictionclubagent@gmail.com';
export const scheduledBudget = '1100000';
export const scheduledSlugs = [
  'openai-predicts',
  'hft-gods',
  'daily-sports',
  'macro-pulse',
  'crypto-vol-swing',
  'us-politics-daily',
] as const;

export function utcDayStart(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
