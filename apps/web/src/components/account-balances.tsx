'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { formatUnits } from 'viem';
import { formatUsdAmount } from '@prediction-club/shared';
import { Button, Skeleton } from '@prediction-club/ui';
import { useUserBalance } from '@/hooks/use-user-balance';
import { type ProfileWallet, useProfileWallets } from '@/hooks/use-profile-wallets';
import { useWithdrawalSnapshot } from '@/hooks/use-withdrawal-snapshot';

function walletStatus(wallet: ProfileWallet) {
  if (wallet.inPredictions == null) return 'Membership inactive';
  if (wallet.isDisabled) return 'Wallet disabled';
  if (wallet.provisioningStatus === 'FAILED') return 'Setup failed';
  if (!wallet.walletAddress || wallet.provisioningStatus !== 'READY') return 'Setup incomplete';
  return null;
}

// Read the same amounts as the withdrawal form, only for the expanded club.
function AvailableFunds({ slug, walletId }: { slug: string; walletId: string }) {
  const { data, error, isValidating, mutate } = useWithdrawalSnapshot(slug, walletId, {
    revalidateOnMount: true,
    shouldRetryOnError: false,
  });
  if (isValidating)
    return <Skeleton aria-busy="true" aria-label="Checking available funds" className="h-16" />;

  const refresh = (
    <Button variant="outline" size="sm" onClick={() => void mutate().catch(() => undefined)}>
      {error ? 'Retry' : 'Refresh'}
    </Button>
  );
  if (error || !data) {
    return (
      <div role="status" className="flex items-center justify-between gap-3">
        Couldn’t check available funds. {refresh}
      </div>
    );
  }
  const pending = data.latest?.status === 'PENDING';
  return (
    <div className="space-y-3 rounded-lg border bg-muted p-3">
      {pending || data.redemptionInProgress ? (
        <p role="status">
          {pending ? 'A withdrawal is pending.' : 'A payout is in progress.'} Check again when it
          finishes.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap gap-x-5 gap-y-1 font-semibold tabular-nums text-brand">
            <span>{formatUnits(BigInt(data.available.pUSD), 6)} pUSD</span>
            {data.available['USDC.e'] !== '0' && (
              <span>{formatUnits(BigInt(data.available['USDC.e']), 6)} USDC.e</span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Pending orders are already set aside. Only pUSD can fund new predictions.
          </p>
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button asChild size="sm">
          <Link href={'/clubs/' + encodeURIComponent(slug) + '#club-treasury'}>Open wallet</Link>
        </Button>
        {refresh}
      </div>
    </div>
  );
}

function ClubWallets({ wallets }: { wallets: ProfileWallet[] }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  if (!wallets.length) return <p className="text-sm text-muted-foreground">No club wallets yet.</p>;
  return (
    <ul className="divide-y">
      {wallets.map((wallet) => {
        const { club, inPredictions } = wallet;
        const status = walletStatus(wallet);
        const open = expanded === wallet.id;
        return (
          <li key={wallet.id} className="space-y-1 py-4 text-sm first:pt-0 last:pb-0">
            <div className="flex items-baseline justify-between gap-3 text-base font-semibold">
              {club ? (
                <Link
                  href={'/clubs/' + encodeURIComponent(club.slug)}
                  className="min-w-0 break-words hover:underline"
                >
                  {club.name}
                </Link>
              ) : (
                'Private club'
              )}
              <span className="tabular-nums">
                {wallet.walletAddress ? '$' + formatUsdAmount(wallet.balance) : '—'}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
              {inPredictions != null && (
                <span>${formatUsdAmount(inPredictions)} in predictions</span>
              )}
              {status ? (
                <span>{status}</span>
              ) : (
                club && (
                  <Button
                    variant="link"
                    className="h-auto gap-2 px-0 py-2 text-[13px] text-foreground"
                    aria-expanded={open}
                    aria-label={'Available to withdraw from ' + club.name}
                    onClick={() => setExpanded(open ? null : wallet.id)}
                  >
                    Available to withdraw
                    {open ? <Minus aria-hidden size={16} /> : <Plus aria-hidden size={16} />}
                  </Button>
                )
              )}
            </div>
            {open && club && !status && <AvailableFunds slug={club.slug} walletId={wallet.id} />}
          </li>
        );
      })}
    </ul>
  );
}

export function AccountBalances() {
  const balance = useUserBalance();
  const profile = useProfileWallets();
  const wallets = profile.error ? undefined : profile.data;

  return (
    <>
      <section>
        <dl className="grid gap-4 rounded-lg border bg-muted p-4 sm:grid-cols-2 sm:gap-6">
          <div>
            <dt className="text-[13px] text-muted-foreground">Balance</dt>
            <dd className="text-2xl font-bold tracking-tight tabular-nums">
              {balance.isLoading || balance.error ? '—' : '$' + formatUsdAmount(balance.balance)}
            </dd>
            <dd className="mt-1 text-[13px] text-muted-foreground">
              Across all clubs. Withdrawals come out once confirmed.
            </dd>
          </div>
          <div className="border-t pt-4 sm:border-l sm:border-t-0 sm:pl-6 sm:pt-0">
            <dt className="text-[13px] text-muted-foreground">In predictions</dt>
            <dd className="text-2xl font-bold tracking-tight tabular-nums text-brand">
              {wallets?.inPredictions != null ? '$' + formatUsdAmount(wallets.inPredictions) : '—'}
            </dd>
            <dd className="mt-1 text-[13px] text-muted-foreground">
              Your balance already excludes these open stakes in your current clubs.
            </dd>
          </div>
        </dl>
        {balance.error && (
          <div role="status" className="flex items-center gap-3 pt-2 text-sm">
            Couldn’t load your balance.
            <Button variant="outline" size="sm" onClick={balance.refresh}>
              Retry
            </Button>
          </div>
        )}
      </section>
      <section className="space-y-4">
        <div>
          <h2 className="text-xl font-bold">Club wallets</h2>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Balances include pUSD and older USDC.e funds.
          </p>
        </div>
        {profile.isLoading ? (
          <Skeleton aria-busy="true" className="h-24 w-full" />
        ) : !wallets ? (
          <div role="status" className="flex items-center justify-between gap-2 text-sm">
            Couldn’t load your club wallets.
            <Button variant="outline" size="sm" onClick={profile.refresh}>
              Retry
            </Button>
          </div>
        ) : (
          <ClubWallets wallets={wallets.wallets} />
        )}
      </section>
    </>
  );
}
