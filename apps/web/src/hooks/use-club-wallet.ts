import useSWR from 'swr';
import useSWRMutation from 'swr/mutation';
import { useSWRConfig } from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import { useApi } from './use-api';

type ClubWalletPayload = {
  wallet: {
    id: string;
    walletAddress: string | null;
    turnkeyWalletAddress: string;
    turnkeyWalletAccountId: string;
    provisioningStatus: 'PENDING' | 'PROVISIONING' | 'READY' | 'FAILED';
    provisioningError: string | null;
    isDisabled: boolean;
    automationReady: boolean;
    createdAt: string;
    balance: string;
    pUsdBalance: string | null;
    redemptionApproval: { roundId: string; title: string } | 'unavailable' | null;
  } | null;
};

export type ClubWalletSummary = NonNullable<ClubWalletPayload['wallet']>;

const clubWalletKey = (slug: string) => `/api/clubs/${slug}/wallet`;

export function useClubWallet(slug?: string) {
  const { fetch, isAuthenticated } = useApi();
  const { mutate } = useSWRConfig();

  const key = slug && isAuthenticated ? clubWalletKey(slug) : null;

  const query = useSWR<ApiResponse<ClubWalletPayload>>(key, (url: string) =>
    fetch<ApiResponse<ClubWalletPayload>>(url)
  );

  const initMutation = useSWRMutation<ApiResponse<ClubWalletPayload>, Error, string | null, void>(
    slug ? `/api/clubs/${slug}/wallet/init` : null,
    (url: string | null) => {
      if (!url) {
        throw new Error('Missing club slug');
      }
      return fetch<ApiResponse<ClubWalletPayload>>(url, {
        method: 'POST',
      });
    }
  );

  const initWallet = async () => {
    if (!slug) {
      throw new Error('Missing club slug');
    }
    await initMutation.trigger(undefined, { throwOnError: false });
    await mutate(clubWalletKey(slug));
  };

  const wallet = query.data?.data?.wallet ?? null;
  type Approval = { walletId: string; roundId: string };
  const redemption = useSWRMutation<ApiResponse<Approval>, Error, string | null, Approval>(
    key ? `${key}/approve-redemption` : null,
    (url: string | null, { arg }: { arg: Approval }) => {
      if (!url) throw new Error('Sign in before approving redemption.');
      return fetch<ApiResponse<Approval>>(url, {
        method: 'POST',
        body: JSON.stringify({ ...arg, intent: 'approve-negative-risk-redemption' }),
      });
    }
  );
  const approveRedemption = async () => {
    const pending = wallet?.redemptionApproval;
    if (!key || !wallet || !pending || pending === 'unavailable') return;
    await redemption.trigger(
      { walletId: wallet.id, roundId: pending.roundId },
      { throwOnError: false }
    );
    await mutate(key);
  };

  const refreshWallet = async () => {
    if (!slug) return;
    await mutate(clubWalletKey(slug));
  };

  return {
    wallet,
    redemption: {
      approve: approveRedemption,
      isApproving: redemption.isMutating,
      error: redemption.error,
      approved: Boolean(wallet && redemption.data?.data?.walletId === wallet.id),
    },
    isLoading: query.isLoading,
    error: query.error,
    initWallet,
    refreshWallet,
    isInitializing: initMutation.isMutating,
    initError: initMutation.error,
  };
}
