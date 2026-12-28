import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { formatUsdAmount } from '@prediction-club/shared';
import { Skeleton } from '@prediction-club/ui';
import type { ClubListItem } from '@/hooks';
import { ClubIcon, clubDisplayName } from '@/components/club-icon';

const gridClass = 'grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3';

export function ClubCardSkeletons({ count = 6 }: { count?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading clubs" className={gridClass}>
      {Array.from({ length: count }, (_, i) => (
        <Skeleton key={i} className="h-52 rounded-lg" />
      ))}
    </div>
  );
}

export function ClubGrid({ clubs }: { clubs: ClubListItem[] }) {
  return (
    <ul className={gridClass}>
      {clubs.map((club) => (
        <li key={club.id}>
          <ClubCard club={club} />
        </li>
      ))}
    </ul>
  );
}

function ClubReturn({ performance }: Pick<ClubListItem, 'performance'>) {
  if (!performance) return '—';
  if (!performance.hasWindowActivity) return 'No activity';
  const percent = performance.simpleReturn * 100;
  const tone = percent > 0.05 ? 'text-success' : percent < -0.05 ? 'text-destructive' : '';
  return (
    <span className={tone}>
      {percent > 0.05 ? '+' : ''}
      {percent.toFixed(1)}%
    </span>
  );
}

export function ClubCard({ club }: { club: ClubListItem }) {
  const { members, predictionRounds } = club._count;
  return (
    <Link
      href={`/clubs/${club.slug}`}
      className="group flex h-full flex-col rounded-lg border bg-muted p-4 transition-colors hover:border-brand/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <div className="flex items-center gap-3">
        <ClubIcon name={club.name} slug={club.slug} />
        <div className="min-w-0">
          <h2 className="line-clamp-2 break-words text-xl font-bold leading-tight tracking-tight">
            {clubDisplayName(club.name)}
          </h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            {members} {members === 1 ? 'member' : 'members'}
          </p>
        </div>
      </div>
      {club.description && (
        <p className="mt-3 line-clamp-2 break-words text-sm leading-normal text-muted-foreground">
          {club.description}
        </p>
      )}
      <div className="mt-auto pt-3.5">
        <div className="flex items-center justify-between gap-2 font-semibold text-brand">
          {predictionRounds === 0
            ? 'No predictions yet'
            : `${predictionRounds} ${predictionRounds === 1 ? 'prediction' : 'predictions'}`}
          <ArrowRight
            className="h-4 w-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5"
            aria-hidden
          />
        </div>
        <div className="mt-3 flex flex-wrap justify-between gap-x-3 gap-y-1 border-t pt-3 text-xs tabular-nums text-muted-foreground">
          <span>${formatUsdAmount(club.activeCommittedVolume)} in play</span>
          <span>
            30-day return · <ClubReturn performance={club.performance} />
          </span>
        </div>
      </div>
    </Link>
  );
}
