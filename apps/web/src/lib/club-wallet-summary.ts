import { prisma, type ClubWallet } from '@prediction-club/db';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import { isAddress } from 'viem';
import { readTradingStatus } from './polymarket-collateral';
import { participatingMemberWhere } from './round-status';
import { pendingRedemption } from './club-redemption';

type Wallet = Pick<
  ClubWallet,
  | 'id'
  | 'userId'
  | 'clubId'
  | 'turnkeyWalletAddress'
  | 'turnkeyWalletAccountId'
  | 'polymarketSafeAddress'
  | 'isDisabled'
  | 'provisioningStatus'
  | 'provisioningError'
  | 'createdAt'
>;

export async function clubWalletSummary(wallet: Wallet) {
  const safe = wallet.polymarketSafeAddress;
  // Read the settlement marker first so a poll observing final settlement
  // refreshes both balances after the worker committed its payout transaction.
  const awaitingSettlement =
    safe && !wallet.isDisabled
      ? await prisma.predictionRoundMember.findMany({
          where: {
            ...participatingMemberWhere,
            userId: wallet.userId,
            settledAt: null,
            predictionRound: { clubId: wallet.clubId, status: 'RESOLVED', settledAt: null },
          },
          select: { predictionRoundId: true },
        })
      : [];
  const [entries, trading] = await Promise.all([
    safe
      ? prisma.ledgerEntry.findMany({
          where: { userId: wallet.userId, clubId: wallet.clubId, safeAddress: safe },
          select: { amount: true },
        })
      : [],
    // A chain outage must not hide the Safe address or historical ledger.
    safe && isAddress(safe) ? readTradingStatus(safe).catch(() => null) : null,
  ]);

  const approval =
    !wallet.isDisabled &&
    wallet.provisioningStatus === 'READY' &&
    safe &&
    isAddress(safe) &&
    awaitingSettlement.length > 0 &&
    trading?.missingOperators.some(
      (op) => op === contracts.collateralAdapter || op === contracts.negRiskCollateralAdapter
    )
      ? await pendingRedemption({
          userId: wallet.userId,
          clubId: wallet.clubId,
          safe,
          missingOperators: trading.missingOperators,
        }).catch(() => 'unavailable' as const)
      : null;
  return {
    id: wallet.id,
    userId: wallet.userId,
    turnkeyWalletAddress: wallet.turnkeyWalletAddress,
    walletAddress: safe,
    isDisabled: wallet.isDisabled,
    turnkeyWalletAccountId: wallet.turnkeyWalletAccountId,
    provisioningStatus: wallet.provisioningStatus,
    provisioningError: wallet.provisioningError,
    createdAt: wallet.createdAt,
    automationReady:
      !wallet.isDisabled && wallet.provisioningStatus === 'READY' && trading?.ready === true,
    pUsdBalance: trading?.balance.toString() ?? null,
    awaitingSettlementRoundIds: awaitingSettlement.map((m) => m.predictionRoundId),
    redemptionApproval: safe && !trading ? ('unavailable' as const) : approval,
    balance: entries.reduce((sum, entry) => sum + BigInt(entry.amount), 0n).toString(),
  };
}
