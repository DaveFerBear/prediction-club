'use client';

import { newOrdersEnabled } from '@/lib/order-availability';
import Link from 'next/link';
import { useMemo } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button, Skeleton } from '@prediction-club/ui';
import { Header } from '@/components/header';
import { ClubPredictionForm } from '@/components/club-prediction-form';
import { useApi, useClub } from '@/hooks';

export default function ClubPredictPage({ params }: { params: { slug: string } }) {
  const searchParams = useSearchParams();
  const { user } = useApi();
  const { club, isLoading, error } = useClub(params.slug);
  const prefill = useMemo(
    () => ({
      marketSlug: searchParams.get('marketSlug')?.trim() || undefined,
      marketId: searchParams.get('marketId')?.trim() || undefined,
      conditionId: searchParams.get('conditionId')?.trim() || undefined,
      outcome: searchParams.get('outcome')?.trim() || undefined,
      title: searchParams.get('marketTitle')?.trim() || undefined,
    }),
    [searchParams]
  );

  if (!newOrdersEnabled) {
    return (
      <>
        <Header />
        <main className="container max-w-2xl space-y-5 py-5 sm:py-7">
          <h1 className="text-2xl font-bold sm:text-3xl">New prediction</h1>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button disabled aria-describedby="orders-paused">
              Make prediction
            </Button>
            <Button asChild variant="outline">
              <Link href={`/clubs/${params.slug}`}>Back to club</Link>
            </Button>
          </div>
        </main>
      </>
    );
  }

  if (isLoading) {
    return (
      <>
        <Header />
        <main aria-busy="true" className="container max-w-3xl space-y-4 py-5 sm:py-7">
          <Skeleton className="h-7 w-3/5" />
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="h-64 rounded-lg" />
        </main>
      </>
    );
  }

  if (error || !club) {
    return (
      <>
        <Header />
        <main className="container space-y-4 py-5 text-center sm:py-7">
          <p className="text-muted-foreground">{error?.message || 'Club not found'}</p>
          <Button asChild variant="outline">
            <Link href="/clubs">Explore clubs</Link>
          </Button>
        </main>
      </>
    );
  }

  return (
    <>
      <Header />

      <main className="container max-w-3xl space-y-5 py-5 sm:py-7">
        <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
          <div className="min-w-0 space-y-1">
            <p className="break-words text-[13px] font-semibold text-brand">{club.name}</p>
            <h1 className="text-2xl font-bold sm:text-3xl">New prediction</h1>
            <p className="text-muted-foreground">
              Pick a market, choose the winner, and set the amount each member puts in.
            </p>
          </div>
          <Button asChild variant="outline" size="sm">
            <Link href={`/clubs/${club.slug}`}>Back to club</Link>
          </Button>
        </div>

        <section className="space-y-3 rounded-lg border bg-muted p-4 sm:p-5">
          <h2 className="text-xl font-bold">Your pick</h2>
          <ClubPredictionForm
            club={club}
            clubSlug={params.slug}
            viewerId={user?.id ?? null}
            prefillMarket={prefill}
          />
        </section>
      </main>
    </>
  );
}
