import type { useClubWallet } from '@/hooks/use-club-wallet';

type WalletState = Pick<
  ReturnType<typeof useClubWallet>,
  'wallet' | 'isLoading' | 'error' | 'isInitializing' | 'initError'
>;

export type ClubSetupStatus =
  | 'loading'
  | 'unavailable'
  | 'disabled'
  | 'provisioning'
  | 'paused'
  | 'approval'
  | 'retry'
  | 'fund'
  | 'ready';

export function walletPusd(balance: string | null | undefined) {
  return balance && /^\d+$/.test(balance) ? BigInt(balance) : null;
}

export function automaticTradingNotice(aiModel: string | null | undefined) {
  return aiModel
    ? `Picks by club admins or AI (${aiModel}) automatically use money from your club wallet.`
    : 'The club’s picks automatically use money from your club wallet.';
}

export function clubSetupStatus(state: WalletState, ordersEnabled: boolean): ClubSetupStatus {
  const { wallet, isLoading, error, isInitializing, initError } = state;
  if (isLoading) return 'loading';
  if (error) return 'unavailable';
  if (wallet?.isDisabled) return 'disabled';
  if (isInitializing || wallet?.provisioningStatus === 'PROVISIONING') return 'provisioning';

  // A missing Polygon read and a confirmed missing allowance both make automationReady false.
  const balance = walletPusd(wallet?.pUsdBalance);
  if (wallet?.provisioningStatus === 'READY' && (!wallet.walletAddress || balance === null)) {
    return 'unavailable';
  }
  if (!ordersEnabled) return 'paused';
  if (!wallet?.automationReady || wallet.provisioningStatus !== 'READY') {
    return initError || wallet?.provisioningStatus === 'FAILED' ? 'retry' : 'approval';
  }
  return balance !== null && balance >= 1_000_000n ? 'ready' : 'fund';
}
