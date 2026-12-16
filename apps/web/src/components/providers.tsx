'use client';

import { useState } from 'react';
import { SWRConfig } from 'swr';
import { AppSessionContext, useSessionQuery } from '@/hooks/use-app-session';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WagmiProvider } from 'wagmi';
import { config } from '@/lib/wagmi';

const sessionCache = { provider: () => new Map() };

export function Providers({ children }: { children: React.ReactNode }) {
  // Keep the session query outside the keyed cache. A late request from a previous
  // account can only update its old cache, including after logout and a new sign-in.
  const session = useSessionQuery();
  const [queryClient] = useState(() => new QueryClient());

  return (
    <QueryClientProvider client={queryClient}>
      <WagmiProvider config={config}>
        <AppSessionContext.Provider value={session}>
          <SWRConfig key={session.user?.id ?? 'signed-out'} value={sessionCache}>
            {children}
          </SWRConfig>
        </AppSessionContext.Provider>
      </WagmiProvider>
    </QueryClientProvider>
  );
}
