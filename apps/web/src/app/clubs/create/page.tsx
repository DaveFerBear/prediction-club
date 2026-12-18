'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Input } from '@prediction-club/ui';
import { Header } from '@/components/header';
import { useApi, useCreateClub } from '@/hooks';

const slugifyName = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

export default function CreateClubPage() {
  const router = useRouter();
  const { isAuthenticated } = useApi();
  const { createClub, isCreating, error: createClubError } = useCreateClub();
  const [error, setError] = useState<string | null>(null);
  const [slugTouched, setSlugTouched] = useState(false);

  const [formData, setFormData] = useState({
    name: '',
    slug: '',
    description: '',
    isPublic: true,
  });

  const slugPreview = useMemo(() => formData.slug || 'your-slug', [formData.slug]);

  const handleNameChange = (value: string) => {
    if (slugTouched) {
      setFormData({ ...formData, name: value });
      return;
    }
    const nextSlug = slugifyName(value);
    setFormData({ ...formData, name: value, slug: nextSlug });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!isAuthenticated) {
      setError('Sign in is required before creating a club.');
      return;
    }

    setError(null);

    try {
      const response = await createClub({
        name: formData.name,
        slug: formData.slug || undefined,
        description: formData.description || undefined,
        isPublic: formData.isPublic,
      });

      if (response.success) {
        router.push(`/clubs/${response.data?.slug}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create club');
    }
  };

  const createError = createClubError ? createClubError.message : null;

  return (
    <>
      <Header />
      <main className="container max-w-xl space-y-5 py-5 sm:py-7">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold sm:text-3xl">Create a club</h1>
          <p className="text-sm text-muted-foreground">
            Set up a new prediction club powered by Polymarket.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-4 rounded-lg border bg-muted p-4 sm:p-5">
            <div className="space-y-1.5">
              <label htmlFor="club-name" className="text-sm font-semibold">
                Club name *
              </label>
              <Input
                id="club-name"
                value={formData.name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder="e.g., Signal Room"
                required
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="club-slug" className="text-sm font-semibold">
                Club link
              </label>
              <Input
                id="club-slug"
                aria-describedby="club-link-preview"
                value={formData.slug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setFormData({ ...formData, slug: e.target.value });
                }}
                placeholder="signal-room"
              />
              <p id="club-link-preview" className="break-words text-[13px] text-muted-foreground">
                /clubs/{slugPreview}
              </p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="club-description" className="text-sm font-semibold">
                Description <span className="font-normal text-muted-foreground">(optional)</span>
              </label>
              <Input
                id="club-description"
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                placeholder="What's your club about?"
              />
            </div>

            <div className="flex items-start gap-2 border-t pt-4">
              <input
                type="checkbox"
                id="isPublic"
                checked={formData.isPublic}
                onChange={(e) => setFormData({ ...formData, isPublic: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 accent-brand"
              />
              <label htmlFor="isPublic" className="text-sm">
                Make this club public (visible to everyone)
              </label>
            </div>
          </div>

          {(error || createError) && (
            <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
              {error || createError}
            </div>
          )}

          <div className="flex items-center gap-3">
            <Button type="button" variant="outline" className="px-4" onClick={() => router.back()}>
              Back
            </Button>
            <Button type="submit" className="flex-1" disabled={!formData.name.trim() || isCreating}>
              {isCreating ? 'Creating…' : 'Create club'}
            </Button>
          </div>

          {!isAuthenticated && (
            <p className="text-center text-[13px] text-muted-foreground">
              Sign in to create a club.
            </p>
          )}
        </form>
      </main>
    </>
  );
}
