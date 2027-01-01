import useSWR from 'swr';
import useSWRMutation from 'swr/mutation';
import { useSWRConfig } from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import type { RedemptionAdapter } from '@/lib/club-redemption';
import { refreshClubBalances } from '@/lib/refresh-club-balances';
import { ApiError, useApi } from './use-api';

type ClubWalletPayload = {
  wallet: {
    id: string;
    userId: string;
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
    awaitingSettlementRoundIds: string[];
    redemptionApproval:
      | { roundId: string; title: string; adapter: RedemptionAdapter }
      | 'unavailable'
      | null;
  } | null;
};

type Approval = { walletId: string; roundId: string };
type ApprovalRequest = Approval & { intent: `approve-${RedemptionAdapter}-redemption` };

export type ClubWalletSummary = NonNullable<ClubWalletPayload['wallet']>;

// Once the operator is approved, redemptionApproval goes away before the
// worker has paid. Follow exactly the approved round through settlement.
export function awaitingApprovedPayout(
  wallet: ClubWalletSummary | null | undefined,
  approval: Approval | undefined,
  userId: string | undefined
) {
  return Boolean(
    wallet &&
    approval &&
    wallet.userId === userId &&
    wallet.id === approval.walletId &&
    wallet.awaitingSettlementRoundIds?.includes(approval.roundId)
  );
}

const clubWalletKey = (slug: string) => `/api/clubs/${slug}/wallet`;

export function useClubWallet(slug?: string) {
  const { fetch, isAuthenticated, user } = useApi();
  const { mutate } = useSWRConfig();

  const key = slug && isAuthenticated ? clubWalletKey(slug) : null;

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

  const redemption = useSWRMutation<ApiResponse<Approval>, Error, string | null, ApprovalRequest>(
    key ? `${key}/approve-redemption` : null,
    (url: string | null, { arg }: { arg: ApprovalRequest }) => {
      if (!url) throw new Error('Sign in before approving redemption.');
      return fetch<ApiResponse<Approval>>(url, {
        method: 'POST',
        body: JSON.stringify(arg),
      });
    }
  );
  const approval = redemption.data?.data;
  const query = useSWR<ApiResponse<ClubWalletPayload>>(
    key,
    (url: string) => fetch<ApiResponse<ClubWalletPayload>>(url),
    {
      onSuccess: (data) => {
        const wallet = data.data?.wallet;
        if (!slug || !wallet || wallet.userId !== user?.id || wallet.id !== approval?.walletId)
          return;
        if (awaitingApprovedPayout(wallet, approval, user.id)) return;
        redemption.reset();
        void refreshClubBalances(mutate, slug, { skipWallet: true });
      },
      refreshInterval: (data) =>
        awaitingApprovedPayout(data?.data?.wallet, approval, user?.id) ? 15_000 : 0,
    }
  );
  const result = query.data?.data?.wallet;
  const denied = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status);
  const wallet = result && result.userId === user?.id && !denied ? result : null;

  const approveRedemption = async () => {
    const pending = wallet?.redemptionApproval;
    if (!key || !wallet || !pending || pending === 'unavailable') return;
    await redemption.trigger(
      {
        walletId: wallet.id,
        roundId: pending.roundId,
        intent: `approve-${pending.adapter}-redemption`,
      },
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
      approved: awaitingApprovedPayout(wallet, approval, user?.id),
    },
    isLoading: query.isLoading,
    error: query.error,
    initWallet,
    refreshWallet,
    isInitializing: initMutation.isMutating,
    initError: initMutation.error,
  };
}
