'use client';

import Link from 'next/link';
import { useRef } from 'react';
import { Search, X } from 'lucide-react';
import { Button, Card, CardContent, Input } from '@prediction-club/ui';
import { ClubCardSkeletons, ClubGrid } from '@/components/club-card';
import { ClubListError } from '@/components/club-list-error';
import { useClubDirectory } from '@/hooks/use-club-directory';

export function ClubDirectory() {
  const input = useRef<HTMLInputElement>(null);
  const {
    clubs,
    total,
    hasMore,
    isLoading,
    error,
    refresh,
    page,
    pageHref,
    query,
    draft,
    edit,
    submit,
  } = useClubDirectory();

  function clear() {
    edit('');
    input.current?.focus();
  }

  return (
    <>
      <form
        role="search"
        className="flex items-center gap-3 sm:gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="relative min-w-0 flex-1">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-muted-foreground"
          />
          <Input
            ref={input}
            name="q"
            type="search"
            aria-label="Search clubs by name or X handle"
            placeholder="Search by name or @handle"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            maxLength={100}
            value={draft}
            onChange={(event) => edit(event.target.value)}
            className="pl-9 pr-10 text-base sm:text-sm [&::-webkit-search-cancel-button]:appearance-none"
          />
          {draft && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Clear search"
              className="absolute right-0.5 top-0.5 text-muted-foreground"
              onClick={clear}
            >
              <X aria-hidden className="h-4 w-4" />
            </Button>
          )}
        </div>
        <span role="status" className="shrink-0 text-sm tabular-nums text-muted-foreground">
          {isLoading ? 'Loading…' : !error && `${total} ${total === 1 ? 'club' : 'clubs'}`}
        </span>
      </form>

      {isLoading ? (
        <ClubCardSkeletons />
      ) : error ? (
        <ClubListError error={error} retry={refresh} next={pageHref(page)} />
      ) : !clubs.length && page > 1 ? (
        <Button asChild variant="outline">
          <Link href={pageHref(1)}>{query ? 'Back to search results' : 'Back to all clubs'}</Link>
        </Button>
      ) : !clubs.length ? (
        <Card className="bg-muted">
          <CardContent className="space-y-2 py-8 text-center">
            <h2 className="text-lg font-semibold">
              {query ? 'No clubs found' : 'No public clubs yet'}
            </h2>
            <p className="text-muted-foreground">
              {query ? 'Try another name or X handle.' : 'Start a club to share your predictions.'}
            </p>
            {query && (
              <Button variant="outline" size="sm" onClick={clear}>
                Show all clubs
              </Button>
            )}
          </CardContent>
        </Card>
      ) : (
        <>
          <ClubGrid clubs={clubs} />
          {(page > 1 || hasMore) && (
            <nav aria-label="Club pages" className="flex items-center justify-center gap-4">
              {page > 1 && (
                <Button asChild variant="outline" size="sm">
                  <Link href={pageHref(page - 1)}>Previous</Link>
                </Button>
              )}
              <span className="text-[13px] text-muted-foreground">Page {page}</span>
              {hasMore && (
                <Button asChild variant="outline" size="sm">
                  <Link href={pageHref(page + 1)}>Next</Link>
                </Button>
              )}
            </nav>
          )}
        </>
      )}
    </>
  );
}
