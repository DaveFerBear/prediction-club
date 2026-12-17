import useSWR from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import { useApi } from './use-api';

export type ProfileWallet = {
  id: string;
  club: { name: string; slug: string } | null;
  walletAddress: string | null;
  provisioningStatus: 'PENDING' | 'PROVISIONING' | 'READY' | 'FAILED';
  isDisabled: boolean;
  balance: string;
  inPredictions: string | null;
};

type ProfileWallets = { wallets: ProfileWallet[]; inPredictions: string };

export function useProfileWallets() {
  const { fetch, isAuthenticated } = useApi();
  const { data, error, isLoading, mutate } = useSWR(
    isAuthenticated ? '/api/profile/wallets' : null,
    (url: string) => fetch<ApiResponse<ProfileWallets>>(url)
  );
  return {
    data: data?.data,
    error,
    isLoading,
    refresh: () => void mutate().catch(() => undefined),
  };
}
