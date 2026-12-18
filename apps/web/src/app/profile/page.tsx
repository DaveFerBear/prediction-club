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
    <>
      <Header />
      <main className="container max-w-2xl space-y-5 py-5 sm:py-7">
        <h1 className="text-2xl font-bold sm:text-3xl">Account</h1>
        {isLoading ? (
          <Skeleton aria-busy="true" className="h-64 rounded-lg" />
        ) : !authenticated || !user ? (
          <Button asChild className="w-full sm:w-auto">
            <Link href={signInHref('/profile')}>Sign in to view your account</Link>
          </Button>
        ) : (
          <>
            <AccountBalances />
            <Card className="bg-muted">
              <CardHeader className="pb-3">
                <CardTitle className="break-words text-lg">
                  {user.email ?? 'Your account'}
                </CardTitle>
                <CardDescription>Signed in with Google</CardDescription>
              </CardHeader>
              <CardContent className="pb-1">
                <details className="disclosure">
                  <summary>Advanced</summary>
                  <div className="space-y-1 break-all pb-3 font-mono text-xs text-muted-foreground">
                    <div>Turnkey sub-org ID · {user.turnkeySubOrgId ?? 'Unavailable'}</div>
                    <div>Turnkey user ID · {user.turnkeyEndUserId ?? 'Unavailable'}</div>
                  </div>
                </details>
              </CardContent>
            </Card>
          </>
        )}
      </main>
    </>
  );
}
