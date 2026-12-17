import useSWRMutation from 'swr/mutation';
import { useSWRConfig } from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import { useApi } from './use-api';
import { ownApplicationKey, type ClubDetail } from './use-club-queries';

type ApplyPayload = { message?: string };
type ApplyResponse = ApiResponse<{ status: 'PENDING' }>;

export function useApplyToClub(slug: string) {
  const { fetch, isAuthenticated } = useApi();
  const { mutate } = useSWRConfig();
  const clubKey = `/api/clubs/${slug}`;

  const mutation = useSWRMutation<ApplyResponse, Error, string, ApplyPayload>(
    `${clubKey}/apply`,
    (url: string, { arg }: { arg: ApplyPayload }) =>
      fetch<ApplyResponse>(url, {
        method: 'POST',
        body: JSON.stringify(arg),
      })
  );

  const apply = async (message?: string) => {
    try {
      const response = await mutation.trigger({ message });
      // The accepted request stays pending even if background refresh fails.
      await Promise.allSettled([
        mutate<ApiResponse<ClubDetail>>(clubKey, (current) =>
          current?.data
            ? { ...current, data: { ...current.data, viewerApplicationStatus: 'PENDING' } }
            : current
        ),
        mutate(ownApplicationKey(slug), { success: true, data: { status: 'PENDING' } }),
      ]);
      return response;
    } catch (error) {
      await Promise.allSettled([mutate(clubKey), mutate(ownApplicationKey(slug))]);
      throw error;
    }
  };

  return {
    apply,
    isAuthenticated,
    isApplying: mutation.isMutating,
    error: mutation.error,
  };
}
