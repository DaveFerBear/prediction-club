import { createContext, useContext } from 'react';
import useSWR from 'swr';
import type { ApiResponse } from '@prediction-club/shared';

type SessionUser = {
  id: string;
  email: string | null;
  walletAddress: string;
  turnkeySubOrgId: string | null;
  turnkeyEndUserId: string | null;
};

type SessionPayload = {
  authenticated: boolean;
  user: SessionUser | null;
  isSystemAdmin: boolean;
};

async function fetchSession(url: string): Promise<ApiResponse<SessionPayload>> {
  const response = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
  });
  const data = (await response.json()) as ApiResponse<SessionPayload>;
  if (!response.ok) {
    throw new Error(data.error?.message ?? 'Failed to load auth session');
  }
  return data;
}

export function useSessionQuery() {
  const { data, error, isLoading, mutate } = useSWR<ApiResponse<SessionPayload>>(
    '/api/auth/session',
    fetchSession
  );

  const authenticated = !error && data?.data?.authenticated === true;
  const user = authenticated ? (data?.data?.user ?? null) : null;

  return {
    authenticated,
    user,
    isSystemAdmin: authenticated && data?.data?.isSystemAdmin === true,
    isLoading,
    error,
    refreshSession: mutate,
  };
}

export const AppSessionContext = createContext<ReturnType<typeof useSessionQuery> | null>(null);

export function useAppSession() {
  const session = useContext(AppSessionContext);
  if (!session) throw new Error('Missing app session provider');
  return session;
}
