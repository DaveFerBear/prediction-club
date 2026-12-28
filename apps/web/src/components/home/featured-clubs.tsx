import Link from 'next/link';
import { useRef } from 'react';
import { ArrowRight } from 'lucide-react';
import type { HomeClubItem } from '@/hooks';
import { ClubIcon, clubDisplayName } from '@/components/club-icon';
import { PredictionRoundListItem } from '@/components/club/PredictionRoundListItem';

// Start with Daily Sports and center as many complete cards as fit.
// A stable ref leaves the reader's scroll position alone on data refresh.
function positionFirstPick(card: HTMLDivElement | null) {
  const row = card?.parentElement;
  if (!card || !row || !card.offsetWidth) return;
  const count = Math.floor(row.clientWidth / card.offsetWidth);
  row.scrollLeft = card.offsetLeft - (row.clientWidth - count * card.offsetWidth) / 2;
}

export function FeaturedClubs({ clubs }: { clubs: HomeClubItem[] }) {
  const drag = useRef<{ x: number; left: number } | null>(null);
  const featured = clubs.flatMap((club) =>
    club.isPublic && club.latestPick ? [{ club, pick: club.latestPick }] : []
  );
  if (!featured.length) return null;

  return (
    <section
      aria-label="Featured clubs"
      tabIndex={0}
      className="full-bleed relative mb-7 flex cursor-grab snap-x snap-proximity overflow-x-auto overscroll-x-contain pb-4 pt-3 [scrollbar-width:none] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand active:cursor-grabbing sm:snap-none [&::-webkit-scrollbar]:hidden"
      onDragStart={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.pointerType !== 'mouse' || event.button !== 0) return;
        drag.current = { x: event.clientX, left: event.currentTarget.scrollLeft };
      }}
      onPointerMove={(event) => {
        if (!drag.current || event.buttons !== 1 || event.pointerType !== 'mouse') return;
        const row = event.currentTarget;
        const distance = event.clientX - drag.current.x;
        // Let links receive normal clicks. Capture only an intentional drag.
        if (!row.hasPointerCapture(event.pointerId)) {
          if (Math.abs(distance) < 5) return;
          row.setPointerCapture(event.pointerId);
        }
        row.scrollLeft = drag.current.left - distance;
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
    >
      {featured.map(({ club, pick }) => {
        const name = clubDisplayName(club.name);
        return (
          <div
            key={club.id}
            ref={club.slug === 'daily-sports' ? positionFirstPick : undefined}
            className="flex min-w-0 max-w-[396px] shrink-0 grow-0 basis-[calc(100%-2rem)] snap-center select-none px-1.5 first:ml-auto last:mr-auto sm:px-2"
          >
            <Link
              href={`/clubs/${club.slug}`}
              prefetch={false}
              draggable={false}
              aria-label={`${name} — view full pick`}
              className="group flex w-full min-w-0 flex-col gap-2.5 rounded-xl border bg-card p-3 shadow-paper transition-colors hover:border-brand/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:p-3.5"
            >
              <div className="flex items-center gap-3">
                <ClubIcon name={club.name} slug={club.slug} />
                <h2 className="min-w-0 flex-1 break-words text-xl leading-[1.18] sm:truncate">
                  {name}
                </h2>
                <ArrowRight
                  aria-hidden
                  size={18}
                  className="shrink-0 text-brand motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5"
                />
              </div>
              <PredictionRoundListItem round={pick} preview />
            </Link>
          </div>
        );
      })}
    </section>
  );
}
