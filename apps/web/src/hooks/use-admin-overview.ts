import { useState } from 'react';
import useSWR from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import type { AdminFilter, AdminOverview, AdminQuery, AdminRange } from '@/lib/admin-overview';
import { ApiError, useApi } from './use-api';
import { useAppSession } from './use-app-session';

function accessError(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

export function useAdminOverview() {
  const session = useAppSession();
  const { fetch } = useApi();
  const [query, setQuery] = useState<AdminQuery>({ range: '7d', filter: 'all', page: 1 });
  const url = `/api/admin/overview?range=${query.range}&filter=${query.filter}&page=${query.page}`;
  const { data, error, isValidating, mutate } = useSWR(
    session.isSystemAdmin ? url : null,
    async (url: string) => {
      const response = await fetch<ApiResponse<AdminOverview>>(url);
      if (!response.data) throw new Error('Overview unavailable');
      return response.data;
    },
    {
      keepPreviousData: true,
      refreshInterval: 30_000,
      shouldRetryOnError: (error) => !accessError(error),
    }
  );

  if (session.isLoading) return { tag: 'loading' } as const;
  if (session.error) return { tag: 'error', retry: session.refreshSession } as const;
  if (!session.authenticated || (accessError(error) && error.status === 401))
    return { tag: 'signedOut' } as const;
  if (!session.isSystemAdmin || accessError(error)) return { tag: 'forbidden' } as const;
  const refresh = () => void mutate().catch(() => undefined);
  if (!data)
    return error ? ({ tag: 'error', retry: refresh } as const) : ({ tag: 'loading' } as const);

  return {
    tag: 'ready',
    data,
    isValidating,
    error,
    refresh,
    setRange: (range: AdminRange) => setQuery({ ...query, range, page: 1 }),
    setFilter: (filter: AdminFilter) => setQuery({ range: data.range, filter, page: 1 }),
    setPage: (page: number) => setQuery({ range: data.range, filter: data.recent.filter, page }),
  } as const;
}
