import Link from 'next/link';
import { Button } from '@prediction-club/ui';
import { ApiError } from '@/hooks/use-api';
import { signInHref } from '@/lib/sign-in';

export function ClubListError({
  error,
  retry,
  next,
}: {
  error: unknown;
  retry: () => void;
  next: string;
}) {
  if (error instanceof ApiError && error.status === 401) {
    return (
      <Button asChild>
        <Link href={signInHref(next)}>Sign in to see your clubs</Link>
      </Button>
    );
  }
  return (
    <div role="alert" className="space-y-3">
      <p className="text-sm text-muted-foreground">Couldn’t load clubs.</p>
      <Button variant="outline" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}
