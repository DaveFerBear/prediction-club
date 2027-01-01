'use client';

import { formatUsdAmount } from '@prediction-club/shared';
import { Button, Card, CardContent, CardHeader, CardTitle } from '@prediction-club/ui';
import type { ClubSetup } from '@/hooks/use-club-setup-status';
import { formatUnits } from 'viem';
import { walletPusd } from '@/lib/club-setup';
import { ClubDepositPopover } from '@/components/club-deposit-popover';
import { CopyableAddress } from '@/components/copyable-address';
import { WithdrawalPanel } from './WithdrawalPanel';

function Redemption({ setup }: { setup: ClubSetup }) {
  const { wallet, redemption, walletInitializing } = setup;
  const pending = wallet?.redemptionApproval;
  if (redemption.approved) {
    return (
      <p role="status" className="text-sm">
        Redemption approved. Waiting for settlement. Your balance will refresh automatically.
      </p>
    );
  }
  if (pending === 'unavailable' || setup.status === 'unavailable') {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        We couldn’t verify your wallet and payout permissions. Refresh to try again.
      </p>
    );
  }
  if (!pending) return null;
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <p className="text-sm font-medium">Pending payout · {pending.title}</p>
      <p className="text-sm">
        To collect this payout, allow Polymarket’s {pending.adapter} redemption adapter to move all
        outcome tokens in this club wallet until you revoke permission. This doesn’t allow pUSD
        spending.
      </p>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">How redemption works</summary>
        The adapter exchanges winning and split positions for pUSD. After approval, settlement
        retries automatically for all payouts in this wallet that use the same adapter.
      </details>
      <Button
        size="sm"
        onClick={() => void redemption.approve()}
        disabled={redemption.isApproving || walletInitializing}
      >
        {redemption.isApproving ? 'Approving…' : 'Approve redemption'}
      </Button>
      {redemption.error && (
        <p role="alert" className="text-xs text-destructive">
          {redemption.error.message}
        </p>
      )}
    </div>
  );
}

export function ClubTreasuryCard({
  slug,
  aiModel,
  setup,
}: {
  slug: string;
  aiModel: string | null | undefined;
  setup: ClubSetup;
}) {
  const { wallet, status } = setup;
  const balance = status === 'unavailable' ? null : walletPusd(wallet?.pUsdBalance);
  const canWithdraw =
    wallet && !wallet.isDisabled && wallet.provisioningStatus === 'READY' && wallet.walletAddress;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Your money in this club</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {wallet ? (
          <>
            <div>
              <div className="text-sm text-muted-foreground">Wallet balance on Polygon</div>
              <div className="break-words text-3xl font-semibold tabular-nums">
                {balance === null ? '—' : formatUnits(balance, 6)} pUSD
              </div>
              <p className="text-xs text-muted-foreground">
                Pending orders and withdrawals can reduce how much you can use.
              </p>
            </div>
            <Redemption setup={setup} />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => void setup.refreshWallet()}>
                Refresh
              </Button>
              {status === 'ready' && (
                <ClubDepositPopover
                  slug={slug}
                  aiModel={aiModel}
                  walletAddress={wallet.walletAddress}
                  canDeposit
                  triggerLabel="Add money"
                />
              )}
              {canWithdraw && <WithdrawalPanel key={wallet.id} slug={slug} walletId={wallet.id} />}
            </div>
            <details className="space-y-1 text-sm text-muted-foreground">
              <summary className="cursor-pointer">Wallet details</summary>
              {wallet.walletAddress && (
                <div className="flex flex-wrap items-center gap-2">
                  Safe address on Polygon
                  <CopyableAddress address={wallet.walletAddress} variant="compact" />
                </div>
              )}
              <p>Club balance including older USDC.e funds · ${formatUsdAmount(wallet.balance)}</p>
              {canWithdraw && <p>New predictions use pUSD. You can withdraw USDC.e separately.</p>}
            </details>
          </>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {status === 'loading'
              ? 'Checking your wallet…'
              : status === 'unavailable'
                ? 'We couldn’t load your club wallet.'
                : status === 'provisioning'
                  ? 'Setting up your club wallet…'
                  : 'You’ll get a wallet for this club when you allow trading.'}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
