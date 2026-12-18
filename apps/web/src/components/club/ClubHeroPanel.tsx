import Link from 'next/link';
import { ClubIcon, clubDisplayName } from '@/components/club-icon';
import type { ClubListItem } from '@/hooks';

type ClubHeroPanelProps = {
  club: Pick<ClubListItem, 'name' | 'isPublic'>;
  membershipLabel?: string | null;
  href?: string;
};

export function ClubHeroPanel({ club, membershipLabel, href }: ClubHeroPanelProps) {
  const title = clubDisplayName(club.name);
  const heading = 'break-words text-[22px] font-bold leading-[1.18] tracking-tight';
  return (
    <div className="flex min-w-0 items-center gap-3">
      <ClubIcon name={club.name} />
      <div className="min-w-0">
        {href ? (
          <h2 className={heading}>
            <Link className="hover:text-brand" href={href}>
              {title}
            </Link>
          </h2>
        ) : (
          <h1 className={`${heading} max-[375px]:text-lg`}>{title}</h1>
        )}
        <div className="mt-[3px] text-[13px] text-muted-foreground">
          {club.isPublic ? 'Public club' : 'Private club'}
          {membershipLabel && <span> · {membershipLabel}</span>}
        </div>
      </div>
    </div>
  );
}
