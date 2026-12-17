'use client';

import type { ReactNode } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Skeleton,
} from '@prediction-club/ui';
import { CopyableAddress } from '@/components/copyable-address';
import type { Application } from '@/hooks';

type AdminConsoleSectionProps = {
  applications: Application[];
  appsLoading: boolean;
  appsError?: Error;
  reviewingId: string | null;
  reviewError?: Error;
  onRetry?: () => void;
  onReview: (applicationId: string, decision: 'approve' | 'decline') => void;
  settingsPanel: ReactNode;
};

export function AdminConsoleSection(props: AdminConsoleSectionProps) {
  const {
    applications,
    appsLoading,
    appsError,
    reviewingId,
    reviewError,
    onReview,
    onRetry,
    settingsPanel,
  } = props;

  return (
    <section
      className="mt-10 rounded-2xl border p-5"
      style={{
        background: '#f8fafc',
        borderColor: 'var(--club-border-strong)',
      }}
    >
      <div className="mb-4">
        <h2 className="text-xl font-semibold text-[color:var(--club-text-primary)]">
          Admin Console
        </h2>
        <p className="text-sm text-[color:var(--club-text-secondary)]">
          Review member access and update club settings.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="border-[color:var(--club-border-soft)] bg-white shadow-sm">
          <CardHeader>
            <CardTitle>Join requests</CardTitle>
          </CardHeader>
          <CardContent>
            {reviewError && (
              <p role="alert" className="mb-3 text-sm text-destructive">
                {reviewError.message}
              </p>
            )}
            {appsLoading ? (
              <Skeleton aria-busy="true" aria-label="Loading requests" className="h-28 w-full" />
            ) : appsError ? (
              <div className="space-y-2">
                <p className="text-sm text-destructive">{appsError.message}</p>
                {onRetry && (
                  <Button variant="outline" size="sm" onClick={onRetry}>
                    Try again
                  </Button>
                )}
              </div>
            ) : applications.length === 0 ? (
              <p className="text-sm text-muted-foreground">No one is waiting to join.</p>
            ) : (
              <div className="space-y-4">
                {applications.map((app) => (
                  <div
                    key={app.id}
                    className="rounded-lg border border-[color:var(--club-border-soft)] p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="break-all font-medium text-[color:var(--club-text-primary)]">
                          {app.user.email || (
                            <CopyableAddress address={app.user.walletAddress} variant="inline" />
                          )}
                        </p>
                        {app.user.email ? (
                          <CopyableAddress
                            address={app.user.walletAddress}
                            variant="compact"
                            className="text-muted-foreground"
                          />
                        ) : null}
                      </div>
                      <Badge variant="outline">
                        {new Date(app.createdAt).toLocaleDateString()}
                      </Badge>
                    </div>

                    {app.message ? (
                      <p className="mt-2 break-words text-sm text-muted-foreground">
                        &ldquo;{app.message}&rdquo;
                      </p>
                    ) : null}

                    <div className="mt-3 flex items-center gap-2">
                      <Button
                        size="sm"
                        onClick={() => onReview(app.id, 'approve')}
                        disabled={reviewingId !== null}
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onReview(app.id, 'decline')}
                        disabled={reviewingId !== null}
                      >
                        Decline
                      </Button>
                      {reviewingId === app.id && <span role="status">Saving…</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {settingsPanel}
      </div>
    </section>
  );
}
