'use client';

import Link from 'next/link';
import { useClubs } from '@/hooks';
import { Button, Card, CardContent } from '@prediction-club/ui';
import { Header } from '@/components/header';
import { ClubListError } from '@/components/club-list-error';
import { ClubCardSkeletons, ClubGrid } from '@/components/club-card';

export default function DashboardPage() {
  const { clubs, isLoading, error, refresh } = useClubs();

  return (
    <>
      <Header />
      <main className="container space-y-5 py-5 sm:py-7">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-2xl font-bold sm:text-3xl">My clubs</h1>
          <Button asChild size="sm" variant="outline">
            <Link href="/clubs/create">Start a club</Link>
          </Button>
        </div>

        {isLoading ? (
          <ClubCardSkeletons count={3} />
        ) : error ? (
          <ClubListError error={error} retry={refresh} next="/dashboard" />
        ) : clubs.length === 0 ? (
          <Card className="bg-muted">
            <CardContent className="py-8 text-center">
              <h2 className="text-lg font-semibold">You haven’t joined a club yet.</h2>
              <p className="mt-1 text-muted-foreground">Browse public clubs to see their picks.</p>
              <Button asChild className="mt-4 w-full sm:w-auto">
                <Link href="/clubs">Explore clubs</Link>
              </Button>
            </CardContent>
          </Card>
        ) : (
          <ClubGrid clubs={clubs} />
        )}
      </main>
    </>
  );
}
