import { useRef } from 'react';
import type { HomeClubItem } from '@/hooks';
import { ClubHeroPanel } from '@/components/club/ClubHeroPanel';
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
      className="full-bleed relative mb-7 flex cursor-grab snap-x snap-proximity overflow-x-auto overscroll-x-contain py-4 [scrollbar-width:none] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand active:cursor-grabbing sm:snap-none [&::-webkit-scrollbar]:hidden"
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
        const href = '/clubs/' + club.slug;
        return (
          <div
            key={club.id}
            ref={club.slug === 'daily-sports' ? positionFirstPick : undefined}
            className="flex min-w-0 max-w-[441px] shrink-0 grow-0 basis-[calc(100%-2rem)] snap-center select-none px-1.5 first:ml-auto last:mr-auto sm:px-2.5"
          >
            <div className="flex w-full min-w-0 flex-col gap-3 rounded-xl border bg-card p-3 shadow-paper sm:gap-[17px] sm:p-[19px]">
              <ClubHeroPanel club={club} href={href} />
              <PredictionRoundListItem round={pick} previewHref={href} />
            </div>
          </div>
        );
      })}
    </section>
  );
}
