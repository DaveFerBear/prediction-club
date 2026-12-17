'use client';

import Script from 'next/script';
import Link from 'next/link';
import { Button, Card, CardContent, CardHeader, CardTitle, Skeleton } from '@prediction-club/ui';
import { Header } from '@/components/header';
import { useAppSession } from '@/hooks';
import { useGoogleSignIn } from '@/hooks/use-google-sign-in';
import { signInReturnPath } from '@/lib/sign-in';

function GoogleButton({ next }: { next: string }) {
  const { state, buttonRef, onReady, onError } = useGoogleSignIn(next);
  if (state.tag === 'unavailable') {
    return <p role="alert">Sign-in is temporarily unavailable. Please try again later.</p>;
  }

  return (
    <>
      <Script src="https://accounts.google.com/gsi/client" onReady={onReady} onError={onError} />
      {state.tag === 'loading' && (
        <Skeleton
          aria-label="Loading sign-in"
          aria-busy="true"
          className="h-10 w-full rounded-full"
        />
      )}
      <div
        ref={buttonRef}
        className={state.tag === 'signingIn' ? 'pointer-events-none opacity-70' : ''}
      />
      {state.tag === 'signingIn' && <p role="status">Signing in…</p>}
      {state.tag === 'ready' && state.error && (
        <p role="alert" className="text-sm text-destructive">
          {state.error}
        </p>
      )}
    </>
  );
}

export default function SignInPage({
  searchParams,
}: {
  searchParams: { next?: string | string[] };
}) {
  const next = signInReturnPath(searchParams.next);
  const { authenticated, isLoading } = useAppSession();
  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="container flex justify-center py-16">
        <Card className="w-full max-w-sm text-center">
          <CardHeader>
            <CardTitle>
              {authenticated ? 'You’re signed in' : 'Sign in to Prediction Club'}
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col items-center gap-3">
            {isLoading ? (
              <Skeleton aria-busy="true" className="h-10 w-full rounded-full" />
            ) : authenticated ? (
              <Button asChild>
                <Link href={next}>Continue</Link>
              </Button>
            ) : (
              <GoogleButton key={next} next={next} />
            )}
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
