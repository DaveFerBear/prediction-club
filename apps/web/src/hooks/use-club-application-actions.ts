import useSWRMutation from 'swr/mutation';
import { useSWRConfig } from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import { useApi } from './use-api';
import { ownApplicationKey, type ClubDetail } from './use-club-queries';

type Pending = { status: 'PENDING'; id: string };
type Cancelled = { status: null };

export function useClubApplicationActions(slug: string) {
  const { fetch, isAuthenticated } = useApi();
  const { mutate } = useSWRConfig();
  const clubKey = `/api/clubs/${slug}`;
  const ownKey = ownApplicationKey(slug);

  const apply = useSWRMutation(
    `${clubKey}/apply`,
    (url: string, { arg }: { arg: { message?: string } }) =>
      fetch<ApiResponse<Pending>>(url, { method: 'POST', body: JSON.stringify(arg) })
  );
  const cancel = useSWRMutation(
    `${clubKey}/applications`,
    (url: string, { arg }: { arg: string }) =>
      fetch<ApiResponse<Cancelled>>(`${url}/${encodeURIComponent(arg)}`, { method: 'DELETE' })
  );

  // Both public and private links should reflect a confirmed change even if
  // the subsequent refresh fails. On a conflict, fetch the winning decision.
  async function sync(response?: ApiResponse<Pending | Cancelled>) {
    if (!response?.data) {
      await Promise.allSettled([mutate(clubKey), mutate(ownKey)]);
      return false;
    }
    const { status } = response.data;
    const id = status === 'PENDING' ? response.data.id : null;
    await Promise.allSettled([
      mutate<ApiResponse<ClubDetail>>(clubKey, (current) =>
        current?.data
          ? {
              ...current,
              data: {
                ...current.data,
                viewerApplicationStatus: status,
                viewerPendingApplicationId: id,
              },
            }
          : current
      ),
      mutate(ownKey, { success: true, data: { status, id } }),
    ]);
    return true;
  }

  return {
    isAuthenticated,
    apply: async (message?: string) =>
      sync(await apply.trigger({ message }, { throwOnError: false })),
    isApplying: apply.isMutating,
    applyError: apply.error,
    cancel: async (id: string) => sync(await cancel.trigger(id, { throwOnError: false })),
    isCancelling: cancel.isMutating,
    cancelError: cancel.error,
  };
}
