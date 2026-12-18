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

  return (
    <>
      <Header />
      <main className="home-page container">
        <div className="home-fade py-6 text-center sm:py-[clamp(12px,20vh-116px,40px)]">
          <h1 className="text-balance text-[36px] leading-[1.08] tracking-[-0.045em] sm:text-[clamp(40px,6.25vh,54px)] sm:leading-none">
            Trade predictions together.
          </h1>
          <p className="mt-2 text-balance text-base leading-normal text-muted-foreground sm:text-lg">
            Create, discover, and join prediction clubs.
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2.5">
            <Button asChild size="lg" className="max-sm:px-4">
              <Link href="/clubs">Explore clubs</Link>
            </Button>
            <Button asChild variant="outline" size="lg" className="max-sm:px-4">
              <Link href="/clubs/create">Start a club</Link>
            </Button>
          </div>
          <p className="mt-[9px] text-[13px] text-muted-foreground">
            Browse public picks without an account or a wallet.
          </p>
        </div>
        {isLoading ? (
          <div
            aria-busy="true"
            className="full-bleed mb-11 mt-3 flex h-[344px] justify-center gap-4 px-5 [@media(max-height:680px)]:h-[324px]"
          >
            <Skeleton className="w-full max-w-[380px] rounded-xl" />
            <Skeleton className="hidden w-[380px] rounded-xl md:block" />
            <Skeleton className="hidden w-[380px] rounded-xl xl:block" />
          </div>
        ) : (
          <FeaturedClubs clubs={data.clubs} />
        )}

        <section className="grid gap-6 pb-6 pt-3 sm:pb-8 md:grid-cols-2 md:gap-12">
          <div className="home-fade">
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
          <div className="home-fade min-w-0">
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
