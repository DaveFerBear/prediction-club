import useSWR, { useSWRConfig } from 'swr';
import useSWRMutation from 'swr/mutation';
import { useState } from 'react';
import { ApiError, useApi } from './use-api';
import type { ApiResponse } from '@prediction-club/shared';

type ApplicationStatus = 'PENDING' | 'APPROVED' | 'REJECTED';
type ViewerApplication = { status: ApplicationStatus | null; id?: string };
export const ownApplicationKey = (slug: string) => `/api/clubs/${slug}/applications/me`;

export interface ClubListItem {
  aiModel?: string | null;
  id: string;
  name: string;
  slug: string;
  description: string | null;
  isPublic: boolean;
  createdByUserId: string | null;
  activeCommittedVolume: string;
  performance?: {
    days: number;
    navStart: string;
    navEnd: string;
    netFlows: string;
    simpleReturn: number;
    hasWindowActivity: boolean;
    realizedPnl: string;
    unrealizedPnl: string;
  } | null;
  _count: {
    members: number;
    predictionRounds: number;
  };
}

export interface ClubDetail {
  activePredictionCount: number;
  aiModel?: string | null;
  viewerApplicationStatus: ApplicationStatus | null;
  viewerPendingApplicationId: string | null;
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  description: string | null;
  isPublic: boolean;
  createdByUserId: string | null;
  activeCommittedVolume: string;
  performance?: {
    days: number;
    navStart: string;
    navEnd: string;
    netFlows: string;
    simpleReturn: number;
    hasWindowActivity: boolean;
    realizedPnl: string;
    unrealizedPnl: string;
  } | null;
  members: Array<{
    role: string;
    user: {
      id: string;
      walletAddress: string | null;
      displayName: string;
    };
  }>;
  predictionRounds: Array<{
    id: string;
    marketTitle: string | null;
    status: string;
    stakeTotal: string;
  }>;
  _count: {
    members: number;
    predictionRounds: number;
  };
}

export interface PredictionRound {
  id: string;
  createdByUserId: string | null;
  targetOutcome: string;
  targetTokenId: string;
  conditionId: string;
  marketId: string;
  marketSlug: string;
  marketTitle: string | null;
  commentary: string | null;
  marketEndAt: string | null;
  status: string;
  outcome: string | null;
  resolvedAt: string | null;
  settledAt: string | null;
  stakeTotal: string;
  createdAt: string;
  orderPrice: string | null;
  totalCommit: string;
  totalPnl: string;
  _count: {
    members: number;
  };
}

export interface Application {
  id: string;
  status: string;
  message: string | null;
  createdAt: string;
  user: {
    id: string;
    walletAddress: string;
    email: string | null;
  };
}

type ClubsPayload = {
  items: ClubListItem[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
};

type PredictionRoundsPayload = {
  items: PredictionRound[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
};

type ApplicationsPayload = {
  items: Application[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
};

export interface UpdateClubInput {
  name: string;
  description?: string | null;
  isPublic: boolean;
}

const clubKey = (slug?: string) => (slug ? `/api/clubs/${slug}` : null);
function predictionRoundsKey(slug?: string, pageSize?: number) {
  if (!slug) return null;
  const url = `/api/clubs/${slug}/predictions`;
  return pageSize ? `${url}?pageSize=${pageSize}` : url;
}
const applicationsKey = (slug?: string, status = 'PENDING') =>
  slug ? `/api/clubs/${slug}/applications?status=${status}` : null;

function useClubList(url: string) {
  const { fetch } = useApi();
  const query = useSWR<ApiResponse<ClubsPayload>, Error>(
    url,
    (key: string) => fetch<ApiResponse<ClubsPayload>>(key),
    { shouldRetryOnError: (e) => !(e instanceof ApiError && e.status === 401) }
  );
  return {
    clubs: query.data?.data?.items ?? [],
    total: query.data?.data?.total ?? 0,
    hasMore: query.data?.data?.hasMore ?? false,
    isLoading: query.isLoading,
    error: query.error,
    refresh: () => void query.mutate().catch(() => undefined),
  };
}

export function useClubs() {
  return useClubList('/api/clubs');
}

export function clubListQuery(page: number, query: string) {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (page > 1) params.set('page', String(page));
  return params.size ? `?${params}` : '';
}

export function usePublicClubs(page = 1, query = '') {
  return useClubList('/api/clubs/public' + clubListQuery(page, query));
}

export function useClub(slug?: string) {
  const { fetch, isAuthenticated } = useApi();
  const detail = useSWR<ApiResponse<ClubDetail>, Error>(
    clubKey(slug),
    (url: string) => fetch<ApiResponse<ClubDetail>>(url),
    { shouldRetryOnError: (e) => !(e instanceof ApiError && e.status === 404) }
  );
  const masked = detail.error instanceof ApiError && detail.error.status === 404;
  const own = useSWR<ApiResponse<ViewerApplication>, Error>(
    masked && isAuthenticated && slug ? ownApplicationKey(slug) : null,
    (url: string) => fetch<ApiResponse<ViewerApplication>>(url)
  );
  const club = masked ? null : (detail.data?.data ?? null);
  return {
    club,
    isLoading: detail.isLoading,
    error: detail.error,
    applicationStatus: masked
      ? (own.data?.data?.status ?? null)
      : (club?.viewerApplicationStatus ?? null),
    pendingApplicationId: masked
      ? (own.data?.data?.id ?? null)
      : (club?.viewerPendingApplicationId ?? null),
    statusLoading: own.isLoading,
    statusError: own.error,
    refresh: () => void Promise.allSettled([detail.mutate(), own.mutate()]),
  };
}

export function usePredictionRounds(slug?: string, pageSize?: number) {
  const { fetch } = useApi();
  const query = useSWR<ApiResponse<PredictionRoundsPayload>, Error>(
    predictionRoundsKey(slug, pageSize),
    (url: string) => fetch<ApiResponse<PredictionRoundsPayload>>(url),
    { shouldRetryOnError: (e) => !(e instanceof ApiError && e.status === 404) }
  );
  return {
    predictionRounds: query.error ? [] : (query.data?.data?.items ?? []),
    isLoading: query.isLoading,
    error: query.error,
    refresh: () => void query.mutate().catch(() => undefined),
  };
}

export function useClubApplications(slug?: string, status = 'PENDING') {
  const { fetch } = useApi();
  const query = useSWR<ApiResponse<ApplicationsPayload>, Error>(
    applicationsKey(slug, status),
    (url: string) => fetch<ApiResponse<ApplicationsPayload>>(url)
  );
  return {
    applications: query.error ? [] : (query.data?.data?.items ?? []),
    total: query.error ? 0 : (query.data?.data?.total ?? 0),
    isLoading: query.isLoading,
    error: query.error,
    refresh: () => void query.mutate().catch(() => undefined),
  };
}

type Review = { applicationId: string; decision: 'approve' | 'decline' };

export function useReviewApplication(slug: string) {
  const { fetch } = useApi();
  const { mutate } = useSWRConfig();
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const mutation = useSWRMutation<ApiResponse<unknown>, Error, string, Review>(
    `/api/clubs/${slug}/applications`,
    (url: string, { arg }: { arg: Review }) =>
      fetch<ApiResponse<unknown>>(`${url}/${arg.applicationId}/${arg.decision}`, { method: 'POST' })
  );

  const review = async (applicationId: string, decision: Review['decision']) => {
    setReviewingId(applicationId);
    try {
      await mutation.trigger({ applicationId, decision }, { throwOnError: false });
      // Another admin may have decided this request, or the response may
      // have been lost. Refresh both lists even on a conflict.
      await Promise.allSettled([mutate(clubKey(slug)), mutate(applicationsKey(slug))]);
    } finally {
      setReviewingId(null);
    }
  };

  return { review, reviewingId, error: mutation.error };
}

export function useUpdateClub(slug: string) {
  const { fetch } = useApi();
  const { mutate } = useSWRConfig();

  type UpdatedClub = ApiResponse<
    Pick<ClubDetail, 'id' | 'slug' | 'name' | 'description' | 'isPublic'>
  >;
  const mutation = useSWRMutation<UpdatedClub, Error, string, UpdateClubInput>(
    `/api/clubs/${slug}`,
    (url: string, { arg }: { arg: UpdateClubInput }) =>
      fetch<UpdatedClub>(url, {
        method: 'PATCH',
        body: JSON.stringify(arg),
      })
  );

  const updateClub = async (input: UpdateClubInput) => {
    const response = await mutation.trigger(input);
    if (response?.success) {
      await Promise.allSettled([
        mutate(clubKey(slug)),
        mutate('/api/clubs/public'),
        mutate('/api/clubs'),
        mutate('/api/home'),
      ]);
    }
    return response;
  };

  return {
    updateClub,
    isUpdating: mutation.isMutating,
    error: mutation.error,
  };
}
