import useSWR, { type SWRConfiguration } from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import type { WithdrawalSnapshot } from '@/lib/withdrawal';
import { useApi } from './use-api';

export const withdrawalUrl = (slug: string) =>
  '/api/clubs/' + encodeURIComponent(slug) + '/wallet/withdraw';

export function useWithdrawalSnapshot(
  slug: string,
  walletId: string,
  options: SWRConfiguration<WithdrawalSnapshot, Error>
) {
  const { user, fetch } = useApi();
  const url = withdrawalUrl(slug);
  return useSWR<WithdrawalSnapshot, Error>(
    user ? [url, user.id, walletId] : null,
    async () => {
      const { data } = await fetch<ApiResponse<WithdrawalSnapshot>>(url, { cache: 'no-store' });
      if (!data || data.walletId !== walletId || data.organizationId !== user?.turnkeySubOrgId)
        throw new Error('The signed-in wallet changed. Reload the page.');
      return data;
    },
    options
  );
}
