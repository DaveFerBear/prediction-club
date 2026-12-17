import { useState, type FormEvent } from 'react';
import { Button, Card, CardContent, CardHeader, CardTitle, Input } from '@prediction-club/ui';
import { type ClubDetail, useUpdateClub } from '@/hooks';

export function ClubSettings({ club }: { club: ClubDetail }) {
  const { updateClub, isUpdating, error } = useUpdateClub(club.slug);
  const [saved, setSaved] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSaved(false);
    const result = await updateClub({
      name: String(form.get('name')).trim(),
      description: String(form.get('description')).trim(),
      isPublic: form.has('public'),
    }).catch(() => null);
    setSaved(result?.success === true);
  }
  return (
    <Card className="border-[color:var(--club-border-soft)] bg-white shadow-sm">
      <CardHeader>
        <CardTitle>Club details</CardTitle>
      </CardHeader>
      <CardContent>
        <form onSubmit={save} onChange={() => setSaved(false)}>
          <fieldset disabled={isUpdating} className="space-y-4">
            <label className="block space-y-2 text-sm font-medium">
              Club name
              <Input name="name" defaultValue={club.name} required maxLength={100} />
            </label>
            <label className="block space-y-2 text-sm font-medium">
              Description
              <Input name="description" defaultValue={club.description ?? ''} maxLength={500} />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="public" defaultChecked={club.isPublic} />
              Anyone can find this club, see its predictions and request to join
            </label>
            <Button type="submit">{isUpdating ? 'Saving…' : 'Save changes'}</Button>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error.message}
              </p>
            )}
            {saved && (
              <p role="status" className="text-sm text-emerald-600">
                Club updated
              </p>
            )}
          </fieldset>
        </form>
      </CardContent>
    </Card>
  );
}
