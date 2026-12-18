import { useState } from 'react';
import Link from 'next/link';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button, Skeleton } from '@prediction-club/ui';
import { type HomeClubItem, usePredictionRounds } from '@/hooks';
import { ClubHeroPanel } from '@/components/club/ClubHeroPanel';
import { PredictionRoundListItem } from '@/components/club/PredictionRoundListItem';

export function FeaturedClubs({ clubs }: { clubs: HomeClubItem[] }) {
  const [selectedSlug, setSelectedSlug] = useState<string>();
  const featured = clubs.filter((club) => club.isPublic && club._count.predictionRounds > 0);
  const club =
    featured.find((item) => item.slug === selectedSlug) ??
    featured.find((item) => item.slug === 'daily-sports') ??
    featured[0];
  const { predictionRounds, isLoading, error, refresh } = usePredictionRounds(club?.slug, 1);

  if (!club) return null;

  const href = '/clubs/' + club.slug;
  const latest = predictionRounds[0];
  const move = (direction: number) => {
    const index = (featured.indexOf(club) + direction + featured.length) % featured.length;
    setSelectedSlug(featured[index].slug);
  };

  return (
    <section
      aria-label="Featured clubs"
      className="min-w-0 space-y-[17px] sm:rounded-xl sm:border sm:bg-card sm:p-[19px] sm:shadow-paper"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0" aria-live="polite" aria-atomic="true">
          <ClubHeroPanel club={club} href={href} />
        </div>
        {featured.length > 1 && (
          <div className="flex shrink-0 gap-1">
            <Button
              size="icon"
              variant="outline"
              className="h-8 w-8 rounded-full"
              onClick={() => move(-1)}
              aria-label="Previous club"
            >
              <ChevronLeft size={16} />
            </Button>
            <Button
              size="icon"
              variant="outline"
              className="h-8 w-8 rounded-full"
              onClick={() => move(1)}
              aria-label="Next club"
            >
              <ChevronRight size={16} />
            </Button>
          </div>
        )}
      </div>
      {isLoading ? (
        <Skeleton className="h-60 rounded-lg" aria-busy="true" />
      ) : error ? (
        <div role="status" className="space-y-3 rounded-lg border bg-muted p-4">
          <p>We couldn’t load this pick.</p>
          <Button onClick={refresh} variant="outline" size="sm">
            Try again
          </Button>
        </div>
      ) : latest ? (
        <PredictionRoundListItem key={latest.id} round={latest} previewHref={href} />
      ) : (
        <Link href={href} className="block text-brand">
          Visit club
        </Link>
      )}
    </section>
  );
}
