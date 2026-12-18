'use client';

import Link from 'next/link';
import { usePublicClubs } from '@/hooks';
import { Button, Card, CardContent } from '@prediction-club/ui';
import { Header } from '@/components/header';
import { ClubListError } from '@/components/club-list-error';
import { ClubCardSkeletons, ClubGrid } from '@/components/club-card';

export default function ClubsPage({ searchParams }: { searchParams: { page?: string } }) {
  const requested = Number(searchParams.page);
  const page = Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
  const { clubs, hasMore, isLoading, error, refresh } = usePublicClubs(page);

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

        {isLoading ? (
          <ClubCardSkeletons />
        ) : error ? (
          <ClubListError error={error} retry={refresh} next="/clubs" />
        ) : !clubs.length && page > 1 ? (
          <Button asChild variant="outline">
            <Link href="/clubs">Back to all clubs</Link>
          </Button>
        ) : clubs.length === 0 ? (
          <Card className="bg-muted">
            <CardContent className="py-8 text-center">
              <h2 className="text-lg font-semibold">No public clubs yet</h2>
              <p className="mt-1 text-muted-foreground">Start a club to share your predictions.</p>
            </CardContent>
          </Card>
        ) : (
          <>
            <ClubGrid clubs={clubs} />
            {(page > 1 || hasMore) && (
              <nav aria-label="Club pages" className="flex items-center justify-center gap-4">
                {page > 1 && (
                  <Button asChild variant="outline" size="sm">
                    <Link href={page === 2 ? '/clubs' : `/clubs?page=${page - 1}`}>Previous</Link>
                  </Button>
                )}
                <span className="text-[13px] text-muted-foreground">Page {page}</span>
                {hasMore && (
                  <Button asChild variant="outline" size="sm">
                    <Link href={`/clubs?page=${page + 1}`}>Next</Link>
                  </Button>
                )}
              </nav>
            )}
          </>
        )}
      </main>
    </>
  );
}
