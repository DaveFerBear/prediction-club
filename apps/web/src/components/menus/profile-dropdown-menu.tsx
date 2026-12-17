'use client';

import Link from 'next/link';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@prediction-club/ui';
import { useApi, useAppSession } from '@/hooks';
import { UserAvatar } from '@/components/user-avatar';

export function ProfileDropdownMenu() {
  const { fetch } = useApi();
  const { user, refreshSession } = useAppSession();
  if (!user) return null;

  const handleSignOut = async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    await refreshSession();
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Account menu">
          <UserAvatar seed={user.id} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64 p-2">
        <DropdownMenuItem asChild>
          <Link href="/profile" className="flex items-center gap-2">
            <UserAvatar seed={user.id} />
            <span className="min-w-0">
              <span className="font-medium">Account</span>
              <span className="block truncate text-xs text-muted-foreground">{user.email}</span>
            </span>
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/dashboard">My clubs</Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/clubs">Explore clubs</Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/markets">Markets</Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/clubs/create">Start a club</Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void handleSignOut()}>Sign out</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
