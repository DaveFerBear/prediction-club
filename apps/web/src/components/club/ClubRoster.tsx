import { Badge, Card, CardContent } from '@prediction-club/ui';
import { UserAvatar } from '@/components/user-avatar';
import type { ClubDetail } from '@/hooks';

export function ClubRoster({
  members,
  viewer,
}: {
  members: ClubDetail['members'];
  viewer?: string;
}) {
  return (
    <section>
      <h2 className="mb-4 text-2xl font-semibold text-[color:var(--club-text-primary)]">Members</h2>
      <Card className="border-[color:var(--club-border-soft)] bg-white shadow-sm">
        <CardContent className="py-4">
          {!members.length ? (
            <p className="text-sm text-muted-foreground">No members yet</p>
          ) : (
            <ul className="space-y-4">
              {members.map(({ user, role }) => (
                <li key={user.id} className="flex items-center gap-3">
                  <UserAvatar seed={user.displayName} />
                  <span className="min-w-0 flex-1 break-words text-sm font-medium">
                    {user.displayName}
                    {user.id === viewer ? ' (you)' : ''}
                  </span>
                  {role === 'ADMIN' && (
                    <Badge variant="outline" className="text-xs">
                      Admin
                    </Badge>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
