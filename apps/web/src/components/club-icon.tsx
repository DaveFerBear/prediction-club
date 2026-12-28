import { Landmark, TrendingUp } from 'lucide-react';
import { Avatar, AvatarFallback, AvatarImage } from '@prediction-club/ui';
import clubAvatarPaths from '@/lib/club-avatar-paths.json';

const avatarPaths: Readonly<Record<string, string>> = clubAvatarPaths;

export function clubAvatarUrl(slug: string) {
  const path = avatarPaths[slug];
  return typeof path === 'string' ? `https://pbs.twimg.com/profile_images/${path}` : null;
}

// Use the wordmark beside the icon. Keep the original name for emoji-only clubs.
export function clubDisplayName(name: string) {
  const words = name.replace(
    /^[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\s]+|[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\s]+$/gu,
    ''
  );
  return words || name;
}

function Football() {
  return (
    <svg
      width="32"
      height="32"
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="16" cy="16" r="13" />
      <path d="m16 10 6 4-2 7H12l-2-7z" fill="currentColor" />
      <path d="M16 10V6l-5-2m5 2 5-2m1 10 5-2 2 4m-19-2-5-2-2 4m9 5-3 4-4-2m15-2 3 4 4-2M9 25l4 4m10-4-4 4" />
    </svg>
  );
}

export function ClubIcon({ name, slug }: { name: string; slug: string }) {
  const avatarUrl = clubAvatarUrl(slug);
  const words = clubDisplayName(name).split(/\s+/);
  const initials = [words[0], words.at(-1)]
    .slice(0, words.length)
    .map((word) => Array.from(word ?? '')[0])
    .join('')
    .toUpperCase();
  const Icon = /\b(sports?|football|soccer)\b/i.test(name)
    ? Football
    : /\b(politics|elections?)\b/i.test(name)
      ? Landmark
      : /\b(crypto|macro|hft)\b/i.test(name)
        ? TrendingUp
        : null;

  return (
    <Avatar key={slug} aria-hidden className="h-[46px] w-[46px] rounded-lg">
      {avatarUrl && (
        <AvatarImage src={avatarUrl} referrerPolicy="no-referrer" alt="" className="object-cover" />
      )}
      <AvatarFallback className="rounded-lg bg-brand-soft text-lg font-bold tracking-tighter text-brand">
        {Icon ? <Icon size={26} strokeWidth={1.7} /> : initials}
      </AvatarFallback>
    </Avatar>
  );
}
