import Link from 'next/link';
import { Button, Skeleton } from '@prediction-club/ui';
import type { ClubSetup } from '@/hooks/use-club-setup-status';
import { ClubDepositPopover } from '@/components/club-deposit-popover';
import { automaticTradingNotice } from '@/lib/club-setup';
import { ClubActionPanel } from './ClubActionPanel';

type Props = {
  slug: string;
  aiModel: string | null | undefined;
  isAdmin: boolean;
  setup: ClubSetup;
};

export function ClubMemberActions({ slug, aiModel, isAdmin, setup }: Props) {
  const { status, wallet, redemption } = setup;
  if (status === 'loading') return <Skeleton aria-busy="true" className="h-32 rounded-xl" />;

  const treasury = (
    <Button asChild variant="outline">
      <a href="#club-treasury">View wallet</a>
    </Button>
  );
  const refresh = (
    <Button variant="outline" onClick={() => void setup.refreshWallet()}>
      Refresh wallet
    </Button>
  );

  if (status === 'unavailable') {
    return (
      <ClubActionPanel
        title="Wallet unavailable"
        description="We couldn’t verify your balance or permissions. Check again before trading."
        primaryAction={refresh}
      />
    );
  }
  if (status === 'disabled') {
    return (
      <ClubActionPanel
        title="Wallet disabled"
        description="Contact the club admin for help with your membership."
        primaryAction={treasury}
      />
    );
  }
  if (status === 'provisioning') {
    return (
      <ClubActionPanel
        title="Setting up your wallet"
        description="Check back in a moment to see whether setup is complete."
        primaryAction={refresh}
      />
    );
  }
  if (
    wallet?.redemptionApproval &&
    wallet.redemptionApproval !== 'unavailable' &&
    !redemption.approved
  ) {
    return (
      <ClubActionPanel
        title="Payout needs approval"
        description={wallet.redemptionApproval.title}
        primaryAction={
          <Button asChild>
            <a href="#club-treasury">Review payout</a>
          </Button>
        }
      />
    );
  }
  if (status === 'paused') {
    return (
      <ClubActionPanel
        title="Club activity"
        description="You can follow existing predictions and review your wallet below."
        primaryAction={
          isAdmin ? (
            <Button disabled aria-describedby="orders-paused">
              Make prediction
            </Button>
          ) : (
            treasury
          )
        }
      />
    );
  }
  if (status === 'approval' || status === 'retry') {
    return (
      <ClubActionPanel
        title={status === 'retry' ? 'Retry wallet setup' : 'Enable automatic trading'}
        description={automaticTradingNotice(aiModel)}
        primaryAction={
          <Button
            className="w-full"
            onClick={() => void setup.initWallet()}
            disabled={setup.walletInitializing || redemption.isApproving}
          >
            Allow trading
          </Button>
        }
      >
        <p className="text-sm">
          This sets up your wallet and gives Polymarket unlimited permission to spend its pUSD and
          move its prediction tokens until revoked.
        </p>
        {setup.walletInitError && (
          <p role="alert" className="text-sm text-destructive">
            {setup.walletInitError.message}
          </p>
        )}
      </ClubActionPanel>
    );
  }
  if (status === 'fund') {
    return (
      <ClubActionPanel
        title="Fund your club wallet"
        description={`Each prediction uses at least 1 pUSD per member. ${automaticTradingNotice(aiModel)}`}
        primaryAction={
          <ClubDepositPopover
            slug={slug}
            aiModel={aiModel}
            walletAddress={wallet?.walletAddress ?? null}
            canDeposit
            triggerLabel="Add money"
            triggerVariant="default"
            triggerSize="default"
            triggerClassName="w-full"
          />
        }
      />
    );
  }
  return isAdmin ? (
    <ClubActionPanel
      title="Make a prediction"
      description="Choose a market and set the same stake for each active member."
      primaryAction={
        <Button asChild className="w-full">
          <Link href={`/clubs/${slug}/predict`}>Make prediction</Link>
        </Button>
      }
    />
  ) : (
    <ClubActionPanel
      title="Automatic trading is on"
      description="The club’s picks use your balance automatically. You can add or withdraw funds in your wallet."
      primaryAction={treasury}
    />
  );
}
