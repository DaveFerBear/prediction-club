'use client';

import Link from 'next/link';
import { useClubs } from '@/hooks';
import { Button, Card, CardContent } from '@prediction-club/ui';
import { Header } from '@/components/header';
import { ClubListError } from '@/components/club-list-error';
import { ClubCard, ClubCardSkeletons } from '@/components/club-card';

export default function DashboardPage() {
  const { clubs, isLoading, error, refresh } = useClubs();

  return (
    <div className="min-h-screen bg-background">
      <Header />

      <main className="container py-8">
        <div className="mb-8 flex flex-col gap-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h1 className="text-3xl font-bold">My clubs</h1>
              <p className="text-muted-foreground">Clubs you belong to</p>
            </div>
            <Link href="/clubs/create">
              <Button className="w-full sm:w-auto">Start a club</Button>
            </Link>
          </div>

          {isLoading ? (
            <ClubCardSkeletons count={3} />
          ) : error ? (
            <ClubListError error={error} retry={refresh} next="/dashboard" />
          ) : clubs.length === 0 ? (
            <Card>
              <CardContent className="py-8 text-center">
                <p className="text-muted-foreground">You haven't joined a club yet.</p>
                <p className="mt-2 text-sm text-muted-foreground">
                  Browse clubs to find one, or start your own.
                </p>
                <div className="mt-4 flex justify-center gap-4">
                  <Link href="/clubs/create">
                    <Button>Start a club</Button>
                  </Link>
                  <Link href="/clubs">
                    <Button variant="outline">Explore clubs</Button>
                  </Link>
                </div>
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {clubs.map((club) => (
                <ClubCard key={club.id} club={club} />
              ))}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
