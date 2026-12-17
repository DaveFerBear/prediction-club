'use client';

import Link from 'next/link';
import { AccountBalances } from '@/components/account-balances';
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
import { useAppSession } from '@/hooks';
import { signInHref } from '@/lib/sign-in';

export default function ProfilePage() {
  const { user, authenticated, isLoading } = useAppSession();
  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="container max-w-3xl py-8">
        <h1 className="mb-8 text-3xl font-bold">Account</h1>
        {isLoading ? (
          <Skeleton aria-busy="true" className="h-64 max-w-xl rounded-xl" />
        ) : !authenticated || !user ? (
          <Button asChild>
            <Link href={signInHref('/profile')}>Sign in to view your account</Link>
          </Button>
        ) : (
          <div className="space-y-6">
            <AccountBalances />
            <Card>
              <CardHeader>
                <CardTitle className="break-words text-lg sm:text-2xl">
                  {user.email ?? 'Your account'}
                </CardTitle>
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
          </div>
        )}
      </main>
    </div>
  );
}
