import { Prisma } from '@prediction-club/db';

// The worker verifies earlier pUSD matches before accepting their cost and size.
// USDC.e rounds predate that flow and only have the original order snapshots.
export const pUsdCommitCount = {
  select: { ledgerEntries: { where: { type: 'COMMIT', asset: 'pUSD' } } },
} as const;

// A client generated for the older worker has only exchange order snapshots.
const tracksReceipts = 'filledShares' in Prisma.PredictionRoundMemberScalarFieldEnum;
export const positionSelect = {
  commitAmount: true,
  payoutAmount: true,
  settledAt: true,
  orderId: true,
  orderStatus: true,
  ...(tracksReceipts && { filledShares: true }),
  orderSizeMatched: true,
  orderPrice: true,
} as const satisfies Prisma.PredictionRoundMemberSelect;
