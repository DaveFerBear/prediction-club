import Link from 'next/link';
import { useRef, useState, type FormEvent } from 'react';
import { Clock3, X } from 'lucide-react';
import { Button, Popover, PopoverContent, PopoverTrigger, Skeleton } from '@prediction-club/ui';
import { useClubApplicationActions, type useClub } from '@/hooks';
import { signInHref } from '@/lib/sign-in';
import { ClubActionPanel } from './ClubActionPanel';

type Props = Pick<
  ReturnType<typeof useClub>,
  'applicationStatus' | 'pendingApplicationId' | 'statusLoading' | 'statusError' | 'refresh'
> & { slug: string; privateLink?: boolean };

function requestNotice(status: Props['applicationStatus'], error: Props['statusError']) {
  if (error) {
    return {
      title: 'Couldn’t check your request',
      description: 'Try again to see whether the club received it.',
    };
  }
  if (status === 'PENDING') {
    return {
      title: 'Request pending',
      description:
        'A club admin will review your request. Cancelling deletes your message. You can apply again.',
    };
  }
  if (status === 'APPROVED') {
    return {
      title: 'Access unavailable',
      description: 'Contact the club admin about your membership.',
    };
  }
  return null;
}

export function ClubJoinPanel({
  slug,
  privateLink = false,
  applicationStatus,
  pendingApplicationId,
  statusLoading,
  statusError,
  refresh,
}: Props) {
  const { apply, isApplying, applyError, cancel, isCancelling, cancelError, isAuthenticated } =
    useClubApplicationActions(slug);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const closeButton = useRef<HTMLButtonElement>(null);
  if (statusLoading) return <Skeleton aria-busy="true" className="h-32 rounded-xl" />;

  const notice = isAuthenticated ? requestNotice(applicationStatus, statusError) : null;
  const declined = isAuthenticated && applicationStatus === 'REJECTED';
  const title =
    notice?.title ??
    (declined ? 'Request declined' : privateLink ? 'Have a private club link?' : 'Request to join');
  const description =
    notice?.description ??
    'Once you join and allow trading, the club’s picks use your club balance automatically.';

  async function sendRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (await apply(message.trim() || undefined)) {
      setMessage('');
      setOpen(false);
    }
  }

  async function cancelRequest() {
    if (pendingApplicationId && (await cancel(pendingApplicationId))) {
      setOpen(false);
    }
  }

  function noticeAction() {
    if (statusError) {
      return (
        <Button variant="outline" onClick={refresh}>
          Try again
        </Button>
      );
    }
    if (applicationStatus !== 'PENDING' || !pendingApplicationId) return null;
    return (
      <div className="space-y-2">
        <Button
          variant="outline"
          className="text-destructive hover:bg-destructive/5 hover:text-destructive"
          onClick={cancelRequest}
          disabled={isCancelling}
        >
          {isCancelling ? 'Cancelling…' : 'Cancel request'}
        </Button>
        {cancelError && (
          <p role="alert" className="text-sm text-destructive">
            {cancelError.message}
          </p>
        )}
      </div>
    );
  }

  const action = notice ? (
    noticeAction()
  ) : !isAuthenticated ? (
    <Button asChild className="w-full">
      <Link href={signInHref('/clubs/' + encodeURIComponent(slug))}>
        {privateLink ? 'Sign in to request access' : 'Sign in to join'}
      </Link>
    </Button>
  ) : (
    <form className="space-y-3 text-left" onSubmit={sendRequest}>
      {declined && <p>You can apply again with a new message.</p>}
      <label className="block space-y-1.5">
        <span className="font-semibold">
          Message to club admins{' '}
          <span className="font-normal text-muted-foreground">(optional)</span>
        </span>
        <textarea
          className="block w-full resize-y rounded-md border bg-background px-3 py-2 text-base focus-visible:outline-brand sm:text-sm"
          rows={3}
          value={message}
          maxLength={500}
          disabled={isApplying}
          onChange={(event) => setMessage(event.target.value)}
        />
      </label>
      {applyError && (
        <p role="alert" className="text-sm text-destructive">
          {applyError.message}
        </p>
      )}
      <Button type="submit" className="w-full" disabled={isApplying}>
        {isApplying
          ? 'Sending…'
          : declined
            ? 'Request again'
            : privateLink
              ? 'Request access'
              : 'Send request'}
      </Button>
    </form>
  );

  if (privateLink) {
    return <ClubActionPanel title={title} description={description} primaryAction={action} />;
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant={notice ? 'secondary' : 'default'}
          className="shrink-0 gap-1.5 rounded-full max-[375px]:px-2 max-[375px]:text-xs"
        >
          {notice && applicationStatus === 'PENDING' && (
            <Clock3 aria-hidden size={14} className="max-[375px]:hidden" />
          )}
          {notice?.title ?? (declined ? 'Request again' : 'Request to join')}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        collisionPadding={12}
        aria-label={title}
        onOpenAutoFocus={(event) => {
          // A second Enter should never cancel a request.
          if (pendingApplicationId) {
            event.preventDefault();
            closeButton.current?.focus();
          }
        }}
        className="max-h-[var(--radix-popover-content-available-height)] w-[min(360px,calc(100vw-24px))] overflow-y-auto rounded-lg p-5 shadow-lg"
      >
        <div className="mb-4 space-y-1.5">
          <h2 className="pr-8 text-lg">{title}</h2>
          <p className="text-muted-foreground">{description}</p>
        </div>
        {action}
        <Button
          ref={closeButton}
          variant="ghost"
          size="icon"
          className="absolute right-2 top-2 text-muted-foreground"
          aria-label="Close"
          onClick={() => setOpen(false)}
        >
          <X aria-hidden size={18} />
        </Button>
      </PopoverContent>
    </Popover>
  );
}
