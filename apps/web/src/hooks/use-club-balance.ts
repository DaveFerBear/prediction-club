import useSWR from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import { useApi } from './use-api';
import type { LedgerEntryLike } from '@/lib/exposure';

type BalancePayload = {
  balance: string;
  history: LedgerEntryLike[];
};

export function useClubBalance(slug?: string) {
  const { fetch } = useApi();
  const key = slug ? `/api/clubs/${slug}/balance` : null;
  const { data, error, isLoading, mutate } = useSWR<ApiResponse<BalancePayload>>(
    key,
    (url: string) => fetch<ApiResponse<BalancePayload>>(url)
  );

  return {
    balance: data?.data?.balance ?? '0',
    history: data?.data?.history ?? [],
    isLoading,
    error,
    refresh: () => void mutate().catch(() => undefined),
  };
}
