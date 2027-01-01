import { Prisma, type PredictionRound, type PredictionRoundMember } from '@prediction-club/db';

export const pendingRoundSelect = Prisma.validator<Prisma.PredictionRoundSelect>()({
  id: true,
  clubId: true,
  conditionId: true,
  marketId: true,
  marketEndAt: true,
  marketSlug: true,
  targetOutcome: true,
  targetTokenId: true,
  status: true,
  outcome: true,
  resolvedAt: true,
  settledAt: true,
  redemptionError: true,
  createdAt: true,
});

export const roundMemberSelect = Prisma.validator<Prisma.PredictionRoundMemberSelect>()({
  id: true,
  userId: true,
  commitAmount: true,
  payoutAmount: true,
  pnlAmount: true,
  redeemedAmount: true,
  orderId: true,
  orderDigest: true,
  orderTradeIds: true,
  filledShares: true,
  orderStatus: true,
  orderSize: true,
  orderSizeMatched: true,
  orderTakingAmount: true,
  orderOutcome: true,
  redemptionAttempt: true,
  redemptionTxHash: true,
  redemptionError: true,
  redeemedAt: true,
  settledAt: true,
  user: {
    select: {
      turnkeySubOrgId: true,
    },
  },
});

export type PendingRound = Prisma.PredictionRoundGetPayload<{ select: typeof pendingRoundSelect }>;

export type RoundMember = Prisma.PredictionRoundMemberGetPayload<{
  select: typeof roundMemberSelect;
}> & {
  clubWallet: {
    id: string;
    turnkeyWalletAddress: string;
    polymarketSafeAddress: string | null;
    polymarketApiKeyId: string | null;
    polymarketApiSecret: string | null;
    polymarketApiPassphrase: string | null;
    provisioningStatus: 'PENDING' | 'PROVISIONING' | 'READY' | 'FAILED';
    isDisabled: boolean;
    turnkeyWalletAccountId: string;
    turnkeyDelegatedUserId: string;
    turnkeyPolicyId: string;
  } | null;
};

export type MemberPayout = Pick<PredictionRoundMember, 'userId' | 'payoutAmount'> & {
  split?: true;
  asset?: 'pUSD' | 'USDC.e';
  pnlAmount?: PredictionRoundMember['pnlAmount'];
  redeemedAmount?: PredictionRoundMember['redeemedAmount'];
  redemptionTxHash?: PredictionRoundMember['redemptionTxHash'];
  redeemedAt?: PredictionRoundMember['redeemedAt'];
};

export type MemberOrder = Pick<PredictionRoundMember, 'orderId'> &
  Partial<
    Pick<
      PredictionRoundMember,
      | 'orderStatus'
      | 'orderTradeIds'
      | 'orderSide'
      | 'orderPrice'
      | 'orderSize'
      | 'orderSizeMatched'
      | 'orderType'
      | 'orderOutcome'
      | 'orderCreatedAt'
      | 'orderTxHashes'
      | 'orderMakingAmount'
      | 'orderTakingAmount'
    >
  >;

export type MarketResolution = Pick<PredictionRound, 'outcome' | 'resolvedAt'> & { split?: true };
