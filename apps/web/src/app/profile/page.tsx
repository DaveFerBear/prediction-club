'use client';

import Link from 'next/link';
import useSWR from 'swr';
import { formatUsdAmount, type ApiResponse } from '@prediction-club/shared';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
} from '@prediction-club/ui';
import { Header } from '@/components/header';
import { useApi, useAppSession } from '@/hooks';
import { signInHref } from '@/lib/sign-in';

type ClubWallet = {
  id: string;
  club: { name: string; slug: string } | null;
  walletAddress: string | null;
  provisioningStatus: 'PENDING' | 'PROVISIONING' | 'READY' | 'FAILED';
  isDisabled: boolean;
  balance: string;
};

function walletStatus(wallet: ClubWallet) {
  if (wallet.isDisabled) return 'Disabled';
  if (wallet.provisioningStatus === 'FAILED') return 'Setup failed';
  if (!wallet.walletAddress || wallet.provisioningStatus !== 'READY') return 'Setup incomplete';
  return null;
}

function ClubWallets() {
  const { fetch } = useApi();
  const { data, error, isLoading, mutate } = useSWR('/api/profile/wallets', (url: string) =>
    fetch<ApiResponse<{ wallets: ClubWallet[] }>>(url)
  );
  if (isLoading) return <Skeleton aria-busy="true" className="h-24 w-full" />;
  const wallets = data?.data?.wallets;
  if (error || !wallets) {
    return (
      <div role="alert" className="flex items-center justify-between gap-2 text-sm">
        Couldn’t load your club wallets.
        <Button variant="outline" size="sm" onClick={() => void mutate()}>
          Retry
        </Button>
      </div>
    );
  }
  if (!wallets.length) return <p className="text-sm text-muted-foreground">No club wallets yet.</p>;
  return (
    <ul className="divide-y">
      {wallets.map((wallet) => (
        <li key={wallet.id} className="flex items-center justify-between gap-3 py-3">
          <div className="min-w-0">
            {wallet.club ? (
              <Link
                href={'/clubs/' + encodeURIComponent(wallet.club.slug)}
                className="block truncate font-medium hover:underline"
              >
                {wallet.club.name}
              </Link>
            ) : (
              'Private club'
            )}
            <p className="text-xs text-muted-foreground">{walletStatus(wallet)}</p>
          </div>
          <span className="tabular-nums">
            {wallet.walletAddress ? '$' + formatUsdAmount(wallet.balance) : '—'}
          </span>
        </li>
      ))}
    </ul>
  );
}

export default function ProfilePage() {
  const { user, authenticated, isLoading } = useAppSession();
  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="container py-8">
        <h1 className="mb-8 text-3xl font-bold">Account</h1>
        {isLoading ? (
          <Skeleton aria-busy="true" className="h-64 max-w-xl rounded-xl" />
        ) : !authenticated || !user ? (
          <Button asChild>
            <Link href={signInHref('/profile')}>Sign in to view your account</Link>
          </Button>
        ) : (
          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="break-all">{user.email ?? 'Your account'}</CardTitle>
                <CardDescription>Signed in with Google</CardDescription>
              </CardHeader>
              <CardContent>
                <details className="text-sm text-muted-foreground">
                  <summary className="cursor-pointer">Advanced</summary>
                  <div className="mt-2 space-y-1 break-all font-mono text-xs">
                    <div>Turnkey sub-org ID · {user.turnkeySubOrgId ?? 'Unavailable'}</div>
                    <div>Turnkey user ID · {user.turnkeyEndUserId ?? 'Unavailable'}</div>
                  </div>
                </details>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Club wallets</CardTitle>
                <CardDescription>
                  Ledger balances include pUSD and legacy USDC.e. Open a club to see how much you
                  can withdraw.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <ClubWallets />
              </CardContent>
            </Card>
          </div>
        )}
      </main>
    </div>
  );
}
