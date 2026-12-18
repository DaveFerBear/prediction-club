import { UserRound } from 'lucide-react';

export function UserAvatar({ name }: { name?: string }) {
  const initials = name
    ?.trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => Array.from(word)[0])
    .join('')
    .toUpperCase();
  return (
    <span
      aria-hidden
      className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-brand-soft text-xs font-semibold text-brand"
    >
      {initials || <UserRound size={18} />}
    </span>
  );
}
