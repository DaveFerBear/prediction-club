import { ClubIcon, clubDisplayName } from '@/components/club-icon';
import type { ClubListItem } from '@/hooks';

type ClubHeroPanelProps = {
  club: Pick<ClubListItem, 'name' | 'slug' | 'isPublic'>;
  membershipLabel?: string | null;
};

export function ClubHeroPanel({ club, membershipLabel }: ClubHeroPanelProps) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <ClubIcon name={club.name} slug={club.slug} />
      <div className="min-w-0">
        <h1 className="break-words text-[22px] leading-[1.18] max-[375px]:text-lg">
          {clubDisplayName(club.name)}
        </h1>
        <div className="mt-[3px] text-[13px] text-muted-foreground">
          {club.isPublic ? 'Public club' : 'Private club'}
          {membershipLabel && <span> · {membershipLabel}</span>}
        </div>
      </div>
    </div>
  );
}
