'use client';

import { formatUsdAmount } from '@prediction-club/shared';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@prediction-club/ui';
import { CopyableAddress } from '@/components/copyable-address';
import { newOrdersEnabled } from '@/lib/order-availability';
import type { ClubWalletSummary } from '@/hooks/use-club-wallet';

type ProvisioningStatus = 'PENDING' | 'PROVISIONING' | 'READY' | 'FAILED';

type TreasuryWallet = {
  walletAddress: string | null;
  balance: string;
  pUsdBalance: string | null;
  automationReady: boolean;
  isDisabled: boolean;
  provisioningStatus: ProvisioningStatus;
  provisioningError: string | null;
  redemptionApproval: ClubWalletSummary['redemptionApproval'];
};

type ClubTreasuryCardProps = {
  wallet: TreasuryWallet | null;
  onInitWallet: () => Promise<void>;
  onRefreshWallet: () => Promise<void>;
  onWithdraw: () => Promise<void>;
  walletInitializing: boolean;
  walletInitError?: Error;
  redemption: {
    approve: () => Promise<void>;
    isApproving: boolean;
    approved: boolean;
    error?: Error;
  };
  withdrawMessage: string | null;
};

export function ClubTreasuryCard(props: ClubTreasuryCardProps) {
  const {
    wallet,
    onInitWallet,
    onRefreshWallet,
    onWithdraw,
    walletInitializing,
    walletInitError,
    redemption,
    withdrawMessage,
  } = props;
  const pending = wallet?.redemptionApproval;

  return (
    <Card className="h-full border-[color:var(--club-border-soft)] shadow-sm">
      <CardHeader>
        <CardTitle>Club Treasury</CardTitle>
        <CardDescription>
          Safe address, treasury balance, and wallet actions for this club.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {wallet ? (
          <div className="space-y-4 rounded-xl border border-[color:var(--club-border-soft)] bg-white p-4">
            <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
              <div className="space-y-1">
                <div className="text-xs font-medium uppercase tracking-wide text-[color:var(--club-text-secondary)]">
                  Treasury Safe
                </div>
                {wallet.walletAddress ? (
                  <CopyableAddress address={wallet.walletAddress} variant="compact" />
                ) : (
                  <span className="text-xs text-muted-foreground">Provisioning in progress</span>
                )}
              </div>
              <div className="text-left md:text-right">
                <div className="text-xs font-medium uppercase tracking-wide text-[color:var(--club-text-secondary)]">
                  Safe balance
                </div>
                <div className="text-3xl font-semibold tabular-nums text-[color:var(--club-text-primary)]">
                  {wallet.pUsdBalance === null ? '—' : formatUsdAmount(wallet.pUsdBalance)} pUSD
                </div>
                <div className="text-xs text-muted-foreground">
                  Ledger, including legacy USDC.e · ${formatUsdAmount(wallet.balance)}
                </div>
              </div>
            </div>

            {redemption.approved ? (
              <p role="status" className="text-sm">
                Redemption approved. The worker will retry automatically. Refresh to check your
                balance.
              </p>
            ) : pending === 'unavailable' ? (
              <p className="text-xs text-muted-foreground">
                Unable to check redemption permissions. Refresh to retry.
              </p>
            ) : pending ? (
              <div className="space-y-2 rounded-lg border p-3">
                <p className="text-sm font-medium">Winning prediction · {pending.title}</p>
                <p className="text-xs text-muted-foreground">
                  Allow Polymarket’s negative-risk redemption adapter to move all CTF outcome tokens
                  in this Safe until revoked. This grants no pUSD spending permission. The worker
                  will retry settlement automatically.
                </p>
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
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              {newOrdersEnabled &&
              !wallet.isDisabled &&
              !wallet.automationReady &&
              wallet.provisioningStatus !== 'PROVISIONING' ? (
                <Button
                  size="sm"
                  onClick={() => void onInitWallet()}
                  disabled={walletInitializing || redemption.isApproving}
                >
                  {walletInitializing ? 'Updating...' : 'Update trading approvals'}
                </Button>
              ) : null}
              <Button size="sm" variant="outline" onClick={() => void onRefreshWallet()}>
                Refresh
              </Button>
              <Button size="sm" variant="outline" onClick={() => void onWithdraw()}>
                Withdraw
              </Button>
            </div>

            {newOrdersEnabled && (
              <p className="text-xs text-muted-foreground">
                {wallet.automationReady
                  ? 'New orders use pUSD. Legacy USDC.e stays in your Safe until converted.'
                  : 'Trading approvals grant Polymarket unlimited pUSD spending and CTF operator permissions. No funds are converted.'}
              </p>
            )}

            {walletInitError ? (
              <p className="text-xs text-destructive">{walletInitError.message}</p>
            ) : null}
            {wallet.provisioningStatus === 'FAILED' ? (
              <p className="text-xs text-destructive">
                {wallet.provisioningError ?? 'Wallet provisioning failed. Retry initialize wallet.'}
              </p>
            ) : null}

            {withdrawMessage ? (
              <p className="text-xs text-muted-foreground">{withdrawMessage}</p>
            ) : null}
          </div>
        ) : newOrdersEnabled ? (
          <div className="space-y-3 rounded-xl border border-[color:var(--club-border-soft)] bg-white p-4">
            <p className="text-sm text-muted-foreground">
              Initialize a club wallet and grant Polymarket unlimited pUSD spending and CTF operator
              permissions.
            </p>
            <Button size="sm" onClick={() => void onInitWallet()} disabled={walletInitializing}>
              {walletInitializing ? 'Initializing...' : 'Initialize wallet'}
            </Button>
            {walletInitError ? (
              <p className="text-xs text-destructive">{walletInitError.message}</p>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Wallet setup is paused while new orders are disabled.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
