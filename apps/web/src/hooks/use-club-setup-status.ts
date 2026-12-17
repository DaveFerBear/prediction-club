import { clubSetupStatus } from '@/lib/club-setup';
import { newOrdersEnabled } from '@/lib/order-availability';
import { useAppSession } from './use-app-session';
import { useClubWallet } from './use-club-wallet';

export function useClubSetupStatus(input: { slug?: string; isMember: boolean }) {
  const { authenticated } = useAppSession();
  const slug = authenticated && input.isMember ? input.slug : undefined;
  const state = useClubWallet(slug);
  return {
    status: slug ? clubSetupStatus(state, newOrdersEnabled) : ('unavailable' as const),
    authenticated,
    wallet: state.wallet,
    walletInitializing: state.isInitializing,
    walletInitError: state.initError,
    initWallet: state.initWallet,
    refreshWallet: state.refreshWallet,
    redemption: state.redemption,
  };
}

export type ClubSetup = ReturnType<typeof useClubSetupStatus>;
