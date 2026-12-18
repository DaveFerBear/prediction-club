import Link from 'next/link';
import { useState } from 'react';
import { Button, Input, Skeleton } from '@prediction-club/ui';
import { useApplyToClub, useAppSession, type useClub } from '@/hooks';
import { signInHref } from '@/lib/sign-in';
import { ClubActionPanel } from './ClubActionPanel';

type Props = Pick<
  ReturnType<typeof useClub>,
  'applicationStatus' | 'statusLoading' | 'statusError' | 'refresh'
> & { slug: string; privateLink?: boolean };

export function ClubJoinPanel({
  slug,
  privateLink = false,
  applicationStatus,
  statusLoading,
  statusError,
  refresh,
}: Props) {
  const { apply, isApplying, error, isAuthenticated } = useApplyToClub(slug);
  const { isLoading } = useAppSession();
  const [message, setMessage] = useState('');
  if (isLoading || statusLoading) return <Skeleton aria-busy="true" className="h-32 rounded-xl" />;
  if (isAuthenticated && statusError) {
    return (
      <ClubActionPanel
        title="Couldn’t check your request"
        description="Try again to see whether the club received it."
        primaryAction={
          <Button variant="outline" onClick={refresh}>
            Try again
          </Button>
        }
      />
    );
  }
  if (isAuthenticated && applicationStatus === 'PENDING') {
    return (
      <ClubActionPanel
        title="Request pending"
        description="The club admin will review your request. Check back here for their answer."
        primaryAction={
          <Button variant="outline" onClick={refresh}>
            Check status
          </Button>
        }
      />
    );
  }
  if (isAuthenticated && applicationStatus === 'APPROVED') {
    return (
      <ClubActionPanel
        title="Access unavailable"
        description="Contact the club admin about your membership."
        primaryAction={
          <Button variant="outline" onClick={refresh}>
            Check status
          </Button>
        }
      />
    );
  }
  const declined = isAuthenticated && applicationStatus === 'REJECTED';
  const title = declined
    ? 'Request declined'
    : privateLink
      ? 'Have a private club link?'
      : 'Join this club';
  const description = declined
    ? 'The admin declined your last request. You can apply again with a new message.'
    : 'Once you join and allow trading, the club’s picks use your club balance automatically.';
  if (!privateLink && !isAuthenticated) {
    return (
      <div className="text-center">
        <Button asChild className="w-full">
          <Link href={signInHref('/clubs/' + encodeURIComponent(slug))}>Sign in to join</Link>
        </Button>
        <p className="mx-auto mt-[9px] max-w-[310px] text-[13px] leading-[1.4] text-muted-foreground">
          {description}
        </p>
      </div>
    );
  }
  return (
    <ClubActionPanel
      title={title}
      description={description}
      primaryAction={
        isAuthenticated ? (
          <Button
            className="w-full"
            disabled={isApplying}
            onClick={() =>
              void apply(message.trim() || undefined)
                .then(() => setMessage(''))
                .catch(() => undefined)
            }
          >
            {isApplying
              ? 'Sending…'
              : declined
                ? 'Request again'
                : privateLink
                  ? 'Request access'
                  : 'Request to join'}
          </Button>
        ) : (
          <Button asChild className="w-full">
            <Link href={signInHref('/clubs/' + encodeURIComponent(slug))}>
              Sign in to request access
            </Link>
          </Button>
        )
      }
    >
      {isAuthenticated && (
        <Input
          value={message}
          maxLength={500}
          onChange={(event) => setMessage(event.target.value)}
          aria-label="Message to club admins"
          placeholder="Message (optional)"
        />
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error.message}
        </p>
      )}
    </ClubActionPanel>
  );
}
