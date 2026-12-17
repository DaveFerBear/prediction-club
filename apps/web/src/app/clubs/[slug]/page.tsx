'use client';

import Link from 'next/link';
import type { CSSProperties } from 'react';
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

const clubPageVars = {
  '--club-bg-accent': 'linear-gradient(135deg, #f7f9fc 0%, #f2f6ff 100%)',
  '--club-border-strong': '#d7e0f0',
  '--club-border-soft': '#e7ecf5',
  '--club-text-primary': '#0f172a',
  '--club-text-secondary': '#475569',
  '--club-success': '#15803d',
  '--club-danger': '#b91c1c',
} as CSSProperties;

export default function ClubPublicPage({ params: { slug } }: { params: { slug: string } }) {
  const { user, isLoading: sessionLoading } = useAppSession();
  const detail = useClub(slug);
  const { club, error } = detail;
  const rounds = usePredictionRounds(club?.slug);
  const balances = useClubBalance(club?.slug);
  const membership = club?.members.find((member) => member.user.id === user?.id);
  const isAdmin = membership?.role === 'ADMIN';
  const setup = useClubSetupStatus({ slug, isMember: !!membership });
  const requests = useClubApplications(isAdmin ? slug : undefined);
  const review = useReviewApplication(slug);
  const join = (privateLink = false) => (
    <ClubJoinPanel
      key={slug + user?.id}
      slug={slug}
      privateLink={privateLink}
      applicationStatus={detail.applicationStatus}
      statusLoading={detail.statusLoading}
      statusError={detail.statusError}
      refresh={detail.refresh}
    />
  );

  if (sessionLoading || detail.isLoading) {
    return (
      <div className="min-h-screen bg-background">
        <Header />
        <main aria-busy="true" aria-label="Loading club" className="container space-y-6 py-8">
          <Skeleton className="h-72 rounded-2xl" />
          <Skeleton className="h-28 rounded-2xl" />
          <Skeleton className="h-48 rounded-2xl" />
        </main>
      </div>
    );
  }

  if (!club || error) {
    const masked = error instanceof ApiError && error.status === 404;
    return (
      <div className="min-h-screen bg-background">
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
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="container space-y-8 py-8" style={clubPageVars}>
        <ClubHeroPanel
          clubName={club.name}
          description={club.description ?? ''}
          isPublic={club.isPublic}
          aiModel={club.aiModel ?? null}
          membershipLabel={membership ? (isAdmin ? 'Admin' : 'Member') : null}
          descriptionContent={
            balances.error ? (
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
            )
          }
          actionPanel={
            membership ? <ClubMemberActions slug={slug} isAdmin={isAdmin} setup={setup} /> : join()
          }
        />

        {membership && (
          <section id="club-treasury" className="scroll-mt-24">
            <ClubTreasuryCard slug={slug} setup={setup} />
          </section>
        )}

        <ClubMetricsPanel
          activeVolumeText={`$${formatUsdAmount(club.activeCommittedVolume)}`}
          returnPct={
            club.performance?.hasWindowActivity ? club.performance.simpleReturn * 100 : null
          }
          membersCount={club._count.members}
          activePredictionsCount={club.activePredictionCount}
          totalPredictionsCount={club._count.predictionRounds}
        />

        <div className="grid gap-8 lg:grid-cols-3">
          <section className="min-w-0 lg:col-span-2">
            <h2 className="mb-4 text-2xl font-semibold text-[color:var(--club-text-primary)]">
              Predictions
            </h2>
            {rounds.isLoading ? (
              <Skeleton aria-busy="true" className="h-52" />
            ) : rounds.error ? (
              <div role="alert" className="space-y-3">
                <p>Couldn’t load predictions.</p>
                <Button onClick={rounds.refresh} variant="outline">
                  Try again
                </Button>
              </div>
            ) : !rounds.predictionRounds.length ? (
              <Card>
                <CardContent className="py-10 text-center text-muted-foreground">
                  No predictions yet
                </CardContent>
              </Card>
            ) : (
              <div className="space-y-4">
                {rounds.predictionRounds.map((round) => (
                  <PredictionRoundListItem key={round.id} round={round} />
                ))}
              </div>
            )}
          </section>
          <ClubRoster members={club.members} viewer={user?.id} />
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
    </div>
  );
}
