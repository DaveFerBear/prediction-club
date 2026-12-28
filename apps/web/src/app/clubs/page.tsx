'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import { Button } from '@prediction-club/ui';
import { Header } from '@/components/header';
import { ClubCardSkeletons } from '@/components/club-card';
import { ClubDirectory } from '@/components/club/ClubDirectory';

export default function ClubsPage() {
  return (
    <>
      <Header />
      <main className="container space-y-5 py-5 sm:py-7">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="text-2xl font-bold sm:text-3xl">Explore clubs</h1>
            <Button asChild size="sm" variant="outline">
              <Link href="/clubs/create">Start a club</Link>
            </Button>
          </div>
          <p className="mt-1 text-muted-foreground">See what each club predicts and why.</p>
        </div>
        <Suspense fallback={<ClubCardSkeletons />}>
          <ClubDirectory />
        </Suspense>
      </main>
    </>
  );
}
