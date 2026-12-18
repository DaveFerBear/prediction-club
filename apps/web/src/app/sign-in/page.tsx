'use client';

import Script from 'next/script';
import Link from 'next/link';
import { Button, Skeleton } from '@prediction-club/ui';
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
          className="h-10 w-full max-w-[260px] rounded-full"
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
    <>
      <Header />
      <main className="container max-w-md py-8 text-center sm:py-12">
        <h1 className="mb-5 text-2xl font-bold sm:text-3xl">
          {authenticated ? 'You’re signed in' : 'Sign in to Prediction Club'}
        </h1>
        <div className="flex flex-col items-center gap-3">
          {isLoading ? (
            <Skeleton aria-busy="true" className="h-10 w-full max-w-[260px] rounded-full" />
          ) : authenticated ? (
            <Button asChild className="w-full max-w-[260px]">
              <Link href={next}>Continue</Link>
            </Button>
          ) : (
            <GoogleButton key={next} next={next} />
          )}
        </div>
      </main>
    </>
  );
}
