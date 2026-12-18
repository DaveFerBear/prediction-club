'use client';

import Link from 'next/link';
import { formatUsdAmount } from '@prediction-club/shared';
import { Button, Skeleton } from '@prediction-club/ui';
import { clubDisplayName } from '@/components/club-icon';
import { Header } from '@/components/header';
import { FeaturedClubs } from '@/components/home/featured-clubs';
import { useHomeData } from '@/hooks';

export default function HomePage() {
  const { data, error, isLoading } = useHomeData();
  const { medianSimpleReturn30d: median, totalAllTimeVolume, publicClubCount } = data.kpis;
  const hasPicks = data.clubs.some((club) => club._count.predictionRounds > 0);

  return (
    <>
      <Header />
      <main className="container">
        <div
          className={`grid grid-cols-1 items-center gap-7 py-6 sm:gap-10 sm:py-10 lg:px-5 lg:py-12 ${hasPicks || isLoading ? 'lg:grid-cols-[1fr_421px]' : ''}`}
        >
          <div className="mx-auto w-full max-w-lg">
            <h1 className="text-balance text-[36px] leading-[1.08] tracking-[-0.045em] sm:text-5xl lg:text-[54px]">
              Trade predictions together.
            </h1>
            <p className="mt-4 max-w-sm text-pretty text-base leading-normal text-muted-foreground sm:text-lg">
              See what clubs predict, read their reasoning, and check the results.
            </p>
            <div className="mt-6 flex flex-col gap-2.5 sm:flex-row">
              <Button asChild size="lg">
                <Link href="/clubs">Explore clubs</Link>
              </Button>
              <Button asChild variant="outline" size="lg">
                <Link href="/clubs/create">Start a club</Link>
              </Button>
            </div>
            <p className="mt-[9px] text-center text-[13px] text-muted-foreground sm:text-left">
              Browse public picks without an account or a wallet.
            </p>
          </div>
          {isLoading ? (
            <Skeleton aria-busy="true" className="h-80 rounded-xl" />
          ) : hasPicks ? (
            <div className="mx-auto w-full min-w-0 max-w-[421px]">
              <FeaturedClubs clubs={data.clubs} />
            </div>
          ) : null}
        </div>

        <section className="grid gap-6 border-t py-6 sm:py-8 md:grid-cols-2 md:gap-12 lg:px-5">
          <div>
            <h2 className="mb-3 text-xl">How it works</h2>
            <details className="disclosure">
              <summary>What does a club do?</summary>
              <p className="pb-4 leading-normal text-muted-foreground">
                A club shares its predictions on real events. An admin or an AI can make picks on
                Polymarket. Open a pick to see what the club expects and how the result is decided.
              </p>
            </details>
            <details className="disclosure">
              <summary>When is my money involved?</summary>
              <p className="pb-4 leading-normal text-muted-foreground">
                Browsing is free. If you join a club, allow trading and fund your club wallet,
                future picks use that balance automatically. You can lose the money you put into a
                prediction.
              </p>
            </details>
            <details className="disclosure">
              <summary>Who holds the money?</summary>
              <p className="pb-4 leading-normal text-muted-foreground">
                Each member has a separate wallet for each club. You can check your balance and
                withdraw available funds on the club page. Prediction Club charges no platform fees.
              </p>
            </details>
          </div>
          <div className="min-w-0">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="text-xl">Public clubs</h2>
              <Link href="/clubs" className="text-[13px] font-semibold text-brand hover:underline">
                Explore all
              </Link>
            </div>
            {isLoading ? (
              <Skeleton className="h-36 rounded-lg" />
            ) : error ? (
              <p className="text-muted-foreground" role="status">
                Club activity is temporarily unavailable.
              </p>
            ) : (
              <>
                <ul className="divide-y border-t">
                  {data.clubs.slice(0, 3).map((club) => (
                    <li key={club.id}>
                      <Link
                        href={`/clubs/${club.slug}`}
                        className="flex min-h-11 items-center justify-between gap-3 py-2 hover:text-brand"
                      >
                        <span className="truncate font-semibold">{clubDisplayName(club.name)}</span>
                        <span className="shrink-0 text-[13px] text-muted-foreground">
                          {club._count.predictionRounds}{' '}
                          {club._count.predictionRounds === 1 ? 'pick' : 'picks'}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
                <details className="disclosure">
                  <summary>Activity across {publicClubCount} public clubs</summary>
                  <div className="space-y-1 pb-3 text-[13px] text-muted-foreground">
                    <p>Total volume · ${formatUsdAmount(totalAllTimeVolume)}</p>
                    <p>
                      Median 30-day return ·{' '}
                      {median === null
                        ? 'No activity'
                        : `${median > 0 ? '+' : ''}${(median * 100).toFixed(1)}%`}
                    </p>
                  </div>
                </details>
              </>
            )}
          </div>
        </section>
      </main>
    </>
  );
}
