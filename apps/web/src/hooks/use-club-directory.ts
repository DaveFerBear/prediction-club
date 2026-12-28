import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { clubListQuery, usePublicClubs } from './use-club-queries';

export function useClubDirectory() {
  const params = useSearchParams();
  const requested = Number(params.get('page'));
  const page = Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
  const query = params.get('q')?.trim().slice(0, 100) ?? '';
  const list = usePublicClubs(page, query);
  const [draft, setDraft] = useState(query);
  const pending = useRef<ReturnType<typeof setTimeout>>();

  // A navigation (including Back) supersedes any unfinished edit.
  useEffect(() => {
    setDraft((value) => (value.trim() === query ? value : query));
    return () => clearTimeout(pending.current);
  }, [query, page]);

  function submit(value: string) {
    clearTimeout(pending.current);
    const term = value.trim();
    // Next syncs native history changes with useSearchParams. SWR owns the read.
    window.history.replaceState(null, '', '/clubs' + clubListQuery(1, term));
  }

  function edit(value: string) {
    setDraft(value);
    clearTimeout(pending.current);
    if (!value.trim()) submit('');
    else pending.current = setTimeout(() => submit(value), 250);
  }

  return {
    ...list,
    page,
    query,
    draft,
    edit,
    submit: () => submit(draft),
    pageHref: (n: number) => '/clubs' + clubListQuery(n, query),
  };
}
