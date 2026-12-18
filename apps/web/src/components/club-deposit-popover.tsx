'use client';

import { useState } from 'react';
import { formatUnits } from 'viem';
import Link from 'next/link';
import { Button, Input, Popover, PopoverContent, PopoverTrigger } from '@prediction-club/ui';
import { useClubWalletDeposit } from '@/hooks/use-club-wallet-deposit';
import { automaticTradingNotice } from '@/lib/club-setup';

const statusLabel: Record<string, string> = {
  connecting: 'Connecting wallet...',
  'switching-chain': 'Switching network...',
  submitting: 'Awaiting wallet signature...',
  confirming: 'Confirming onchain...',
  recording: 'Recording deposit...',
};

export function ClubDepositPopover(props: {
  slug: string;
  aiModel: string | null | undefined;
  walletAddress: string | null;
  canDeposit: boolean;
  triggerLabel?: string;
  triggerVariant?: 'default' | 'outline' | 'secondary' | 'ghost';
  triggerSize?: 'default' | 'sm' | 'lg' | 'icon';
  triggerClassName?: string;
}) {
  const {
    slug,
    aiModel,
    walletAddress,
    canDeposit,
    triggerLabel = 'Deposit into club',
    triggerVariant = 'outline',
    triggerSize = 'sm',
    triggerClassName,
  } = props;
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('10');
  const [hash, setHash] = useState('');
  const { state, isBusy, submitDeposit, restore, retryDeposit, cancelUnsigned } =
    useClubWalletDeposit(slug);
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen && state.tag !== 'success') restore();
    setOpen(nextOpen);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          size={triggerSize}
          variant={triggerVariant}
          disabled={!walletAddress && !canDeposit}
          className={triggerClassName}
        >
          {triggerLabel}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 max-w-[calc(100vw-2rem)] space-y-3">
        <div className="text-sm font-medium">Fund your club wallet</div>
        {isBusy ? (
          <p role="status" className="text-sm">
            {statusLabel[state.tag]}
          </p>
        ) : state.tag === 'success' ? (
          <>
            <p role="status" className="text-sm text-emerald-600">
              Deposit recorded. <TransactionLink hash={state.txHash} />
            </p>
            <Button size="sm" variant="outline" onClick={restore}>
              New deposit
            </Button>
          </>
        ) : state.tag === 'pending' ? (
          <>
            <p className="text-sm">
              Check your {formatUnits(BigInt(state.payment.amount), 6)} pUSD transfer before sending
              more. Recording it again will not send funds.
            </p>
            {state.payment.txHash ? (
              <TransactionLink hash={state.payment.txHash} />
            ) : (
              <Input
                value={hash}
                onChange={(event) => setHash(event.target.value)}
                aria-label="Polygon transaction hash"
                placeholder="Paste the transaction hash"
              />
            )}
            {state.message && (
              <p role="alert" className="text-xs text-destructive">
                {state.message}
              </p>
            )}
            <Button size="sm" className="w-full" onClick={() => void retryDeposit(hash)}>
              Retry recording
            </Button>
            {!state.payment.txHash && (
              <Button size="sm" variant="outline" onClick={() => void cancelUnsigned()}>
                I checked my wallet. No transfer was sent.
              </Button>
            )}
          </>
        ) : !walletAddress || !canDeposit ? (
          <p className="text-xs text-muted-foreground">Complete wallet setup before depositing.</p>
        ) : (
          <>
            <p className="text-sm">{automaticTradingNotice(aiModel)}</p>
            <p className="text-xs text-muted-foreground">
              Sign a pUSD transfer on Polygon in your browser wallet. USDC.e cannot fund new orders.
            </p>
            <label className="text-xs text-muted-foreground" htmlFor="club-deposit-amount">
              Amount (pUSD)
            </label>
            <Input
              id="club-deposit-amount"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              placeholder="10"
              inputMode="decimal"
            />
            <Button
              size="sm"
              className="w-full"
              onClick={() => void submitDeposit({ amount, clubWalletAddress: walletAddress })}
            >
              Confirm deposit
            </Button>
            {state.tag === 'error' && (
              <p role="alert" className="text-xs text-destructive">
                {state.message}
              </p>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

function TransactionLink({ hash }: { hash: string }) {
  return (
    <Link
      href={`https://polygonscan.com/tx/${hash}`}
      target="_blank"
      rel="noreferrer"
      className="text-sm underline"
    >
      View transaction {hash.slice(0, 10)}…
    </Link>
  );
}
