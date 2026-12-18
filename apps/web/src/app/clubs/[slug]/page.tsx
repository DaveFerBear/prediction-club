'use client';

import Link from 'next/link';
import { formatUsdAmount } from '@prediction-club/shared';
import { Button, Card, CardContent, Skeleton } from '@prediction-club/ui';
import {
  ApiError,
  useAppSession,
  useClub,
  useClubBalance,
  useClubSetupStatus,
  useClubApplications,
  usePredictionRounds,
  useReviewApplication,
} from '@/hooks';
import { Header } from '@/components/header';
import { ClubJoinPanel } from '@/components/club/ClubJoinPanel';
import { ClubMemberActions } from '@/components/club/ClubMemberActions';
import { ClubExposureChart } from '@/components/club/ClubExposureChart';
import { AdminConsoleSection } from '@/components/club/AdminConsoleSection';
import { ClubHeroPanel } from '@/components/club/ClubHeroPanel';
import { ClubMetricsPanel } from '@/components/club/ClubMetricsPanel';
import { ClubRoster } from '@/components/club/ClubRoster';
import { ClubSettings } from '@/components/club/ClubSettings';
import { ClubTreasuryCard } from '@/components/club/ClubTreasuryCard';
import { PredictionRoundListItem } from '@/components/club/PredictionRoundListItem';

export default function ClubPublicPage({ params: { slug } }: { params: { slug: string } }) {
  const { user, isLoading: sessionLoading } = useAppSession();
  const detail = useClub(slug);
  const { club, error } = detail;
  const rounds = usePredictionRounds(club?.slug);
  const [latest, ...earlier] = rounds.predictionRounds;
  const balances = useClubBalance(club?.slug);
  const membership = club?.members.find((member) => member.user.id === user?.id);
  const isAdmin = membership?.role === 'ADMIN';
  const setup = useClubSetupStatus({ slug, isMember: !!membership });
  const requests = useClubApplications(isAdmin ? slug : undefined);
  const review = useReviewApplication(slug);
  const join = (privateLink = false) => (
    <ClubJoinPanel
      key={`${slug}:${user?.id}:${detail.pendingApplicationId}`}
      slug={slug}
      privateLink={privateLink}
      applicationStatus={detail.applicationStatus}
      pendingApplicationId={detail.pendingApplicationId}
      statusLoading={detail.statusLoading}
      statusError={detail.statusError}
      refresh={detail.refresh}
    />
  );

  if (sessionLoading || detail.isLoading) {
    return (
      <>
        <Header />
        <main aria-busy="true" aria-label="Loading club" className="container space-y-6 py-8">
          <Skeleton className="h-24 rounded-2xl" />
          <Skeleton className="h-72 rounded-2xl" />
          <Skeleton className="h-48 rounded-2xl" />
        </main>
      </>
    );
  }

  if (!club || error) {
    const masked = error instanceof ApiError && error.status === 404;
    return (
      <>
        <Header />
        <main className="container max-w-lg space-y-4 py-12 text-center">
          {masked ? (
            join(true)
          ) : (
            <>
              <p role="alert">Couldn’t load this club.</p>
              <Button onClick={detail.refresh}>Try again</Button>
            </>
          )}
          <div>
            <Button asChild variant="outline">
              <Link href="/clubs">Explore clubs</Link>
            </Button>
          </div>
        </main>
      </>
    );
  }

  return (
    <>
      <Header />
      <main className="container space-y-7 py-[var(--gutter)]">
        <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-9">
          <div className="min-w-0">
            <div className="flex items-center justify-between gap-2">
              <ClubHeroPanel
                club={club}
                membershipLabel={membership ? (isAdmin ? 'Admin' : 'Member') : null}
              />
              {membership ? (
                <a
                  className="shrink-0 py-2 text-[13px] font-semibold text-brand hover:underline"
                  href="#club-treasury"
                >
                  Your wallet
                </a>
              ) : (
                join()
              )}
            </div>
            <section className="my-[17px]">
              <h2 className="sr-only">{latest ? 'Latest prediction' : 'Predictions'}</h2>
              {rounds.isLoading ? (
                <Skeleton aria-busy="true" className="h-64 rounded-lg" />
              ) : rounds.error ? (
                <div role="alert" className="space-y-3 rounded-lg border bg-muted p-4">
                  <p>Couldn’t load predictions.</p>
                  <Button onClick={rounds.refresh} variant="outline">
                    Try again
                  </Button>
                </div>
              ) : latest ? (
                <PredictionRoundListItem key={latest.id} round={latest} />
              ) : (
                <Card className="bg-muted">
                  <CardContent className="py-10 text-center text-muted-foreground">
                    No predictions yet
                  </CardContent>
                </Card>
              )}
            </section>
            {membership && (
              <div id="club-actions" className="scroll-mt-6 space-y-4">
                <ClubMemberActions
                  slug={slug}
                  aiModel={club.aiModel}
                  isAdmin={isAdmin}
                  setup={setup}
                />
                <section id="club-treasury" className="scroll-mt-6">
                  <ClubTreasuryCard slug={slug} aiModel={club.aiModel} setup={setup} />
                </section>
              </div>
            )}
            <a
              className="mx-auto mt-3 block w-fit py-1 text-[13px] font-semibold text-brand hover:underline lg:hidden"
              href="#club-stats"
            >
              About this club and stats
            </a>
            {earlier.length > 0 && (
              <section className="mt-6 space-y-4 border-t pt-5">
                <h2 className="text-lg">Earlier predictions</h2>
                {earlier.map((round) => (
                  <PredictionRoundListItem key={round.id} round={round} />
                ))}
              </section>
            )}
          </div>
          <aside id="club-stats" className="min-w-0 scroll-mt-6 space-y-6">
            <section className="space-y-1.5">
              <h2 className="text-lg">About this club</h2>
              {club.description && (
                <p className="break-words leading-normal text-muted-foreground">
                  {club.description}
                </p>
              )}
              <p className="leading-normal text-muted-foreground">
                {club.aiModel
                  ? `Club admins and AI (${club.aiModel}) can both make picks.`
                  : 'Club admins make the picks.'}
              </p>
            </section>
            <ClubMetricsPanel
              activeVolumeText={`$${formatUsdAmount(club.activeCommittedVolume)}`}
              returnPct={
                club.performance?.hasWindowActivity ? club.performance.simpleReturn * 100 : null
              }
              membersCount={club._count.members}
              activePredictionsCount={club.activePredictionCount}
              totalPredictionsCount={club._count.predictionRounds}
            >
              {balances.error ? (
                <p role="status" className="text-sm text-muted-foreground">
                  Exposure history is unavailable.{' '}
                  <Button variant="ghost" size="sm" onClick={balances.refresh}>
                    Try again
                  </Button>
                </p>
              ) : (
                <ClubExposureChart
                  history={balances.history}
                  isLoading={balances.isLoading}
                  createdAt={club.createdAt}
                />
              )}
            </ClubMetricsPanel>
            <ClubRoster members={club.members} viewer={user?.id} />
          </aside>
        </div>
        {isAdmin && (
          <AdminConsoleSection
            applications={requests.applications}
            appsLoading={requests.isLoading}
            appsError={requests.error}
            onRetry={requests.refresh}
            reviewingId={review.reviewingId}
            onReview={review.review}
            reviewError={review.error}
            settingsPanel={<ClubSettings club={club} key={club.id} />}
          />
        )}
      </main>
    </>
  );
}
