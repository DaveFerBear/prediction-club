import { useMemo } from 'react';
import { useAppSession } from './use-app-session';
import { useClubWallet } from './use-club-wallet';

export type ClubSetupStepStatus = 'idle' | 'in-progress' | 'complete';

export type ClubSetupStep = {
  id: 'signed-in' | 'club-wallet' | 'funded' | 'ready';
  label: string;
  hint: string;
  active: boolean;
  status: ClubSetupStepStatus;
};

export function useClubSetupStatus(input: { slug?: string; isMember: boolean }) {
  const { authenticated, isLoading: isSessionLoading } = useAppSession();
  const walletState = useClubWallet(
    authenticated && input.isMember && input.slug ? input.slug : undefined
  );
  const wallet = walletState.wallet;
  const walletProvisioningStatus = wallet?.provisioningStatus;
  const walletProvisioningError = wallet?.provisioningError;

  const walletReady = Boolean(wallet && !wallet.isDisabled);
  const provisioningReady = Boolean(wallet && !wallet.isDisabled && wallet.automationReady);
  const funded = useMemo(() => {
    if (!wallet) return false;
    try {
      return BigInt(wallet.pUsdBalance ?? '0') >= 1_000_000n;
    } catch {
      return false;
    }
  }, [wallet]);

  const signedInStep: ClubSetupStep = {
    id: 'signed-in',
    label: 'Signed in',
    hint: authenticated ? 'Turnkey session active.' : 'Continue with Google.',
    active: true,
    status: isSessionLoading ? 'in-progress' : authenticated ? 'complete' : 'idle',
  };

  const walletStep: ClubSetupStep = {
    id: 'club-wallet',
    label: 'Club wallet provisioned',
    hint: !walletReady
      ? walletState.isInitializing
        ? 'Initializing wallet...'
        : 'Initialize your per-club wallet.'
      : walletProvisioningStatus === 'PROVISIONING'
        ? 'Provisioning Safe + approvals + CLOB credentials...'
        : walletProvisioningStatus === 'FAILED'
          ? (walletProvisioningError ?? 'Provisioning failed. Retry initialize wallet.')
          : walletProvisioningStatus === 'READY'
            ? wallet?.pUsdBalance == null
              ? 'Unable to check Polygon approvals. Refresh to retry.'
              : wallet.automationReady
                ? 'Safe and trading credentials are ready.'
                : 'Update pUSD trading approvals in your club treasury.'
            : 'Waiting to provision.',
    active: authenticated && input.isMember,
    status:
      !authenticated || !input.isMember
        ? 'idle'
        : provisioningReady
          ? 'complete'
          : walletState.isLoading || walletState.isInitializing
            ? 'in-progress'
            : 'idle',
  };

  const fundedStep: ClubSetupStep = {
    id: 'funded',
    label: 'Safe funded',
    hint: funded ? 'Balance detected.' : 'Fund your club wallet with at least 1 pUSD.',
    active: authenticated && input.isMember && provisioningReady,
    status: funded ? 'complete' : 'idle',
  };

  const ready = authenticated && provisioningReady && funded;
  const readyStep: ClubSetupStep = {
    id: 'ready',
    label: 'Ready to trade',
    hint: ready ? 'Eligible for autonomous round execution.' : 'Complete steps above.',
    active: authenticated && input.isMember,
    status: ready ? 'complete' : 'idle',
  };

  return {
    steps: [signedInStep, walletStep, fundedStep, readyStep] as ClubSetupStep[],
    ready,
    authenticated,
    isMember: input.isMember,
    wallet,
    walletLoading: walletState.isLoading,
    walletInitializing: walletState.isInitializing,
    walletInitError: walletState.initError,
    redemption: walletState.redemption,
    initWallet: walletState.initWallet,
    refreshWallet: walletState.refreshWallet,
  };
}
