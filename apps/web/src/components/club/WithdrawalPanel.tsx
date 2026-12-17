'use client';
import { useState, useRef, useEffect } from 'react';
import Script from 'next/script';
import { formatUnits } from 'viem';
import { Button, Input } from '@prediction-club/ui';
import { useWithdrawal } from '@/hooks/use-withdrawal';
import { getExplorerTxUrl } from '@/lib/polymarket';

function GoogleConfirmation({
  nonce,
  confirm,
}: {
  nonce: string;
  confirm: (token: string) => Promise<void>;
}) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const element = useRef<HTMLDivElement>(null);
  const handler = useRef(confirm);
  useEffect(() => {
    handler.current = confirm;
  }, [confirm]);
  const clientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID;
  useEffect(() => {
    if (status !== 'ready' || !clientId || !element.current || !window.google) return;
    const target = element.current;
    let active = true;
    window.google.accounts.id.initialize({
      client_id: clientId,
      nonce,
      auto_select: false,
      ux_mode: 'popup',
      callback: ({ credential }: { credential?: string }) => {
        if (!active) return;
        active = false;
        void handler.current(credential ?? '');
      },
    });
    window.google.accounts.id.renderButton(target, {
      type: 'standard',
      text: 'continue_with',
      size: 'large',
    });
    return () => {
      active = false;
      target.replaceChildren();
    };
  }, [clientId, nonce, status]);
  return (
    <>
      <Script
        src="https://accounts.google.com/gsi/client"
        onReady={() => setStatus('ready')}
        onError={() => setStatus('failed')}
      />
      <div ref={element} />
      {(!clientId || status === 'failed') && (
        <p role="alert">Google confirmation is unavailable. Please try again later.</p>
      )}
    </>
  );
}

const units = (amount: string) => formatUnits(BigInt(amount), 6);
type Props = { slug: string; walletId: string };
export function WithdrawalPanel(props: Props) {
  const [open, setOpen] = useState(false);
  return open ? (
    <WithdrawalForm {...props} close={() => setOpen(false)} />
  ) : (
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
      Withdraw
    </Button>
  );
}

function WithdrawalForm({ slug, walletId, close }: Props & { close: () => void }) {
  const w = useWithdrawal(slug, walletId);
  const { step, snapshot, latest, pending, asset } = w;
  const busy = step.tag === 'sending' || step.tag === 'connecting' || step.tag === 'signing';
  const uncertain = step.tag === 'tracking' && step.id !== latest?.id;
  const amount = snapshot ? units(snapshot.available[asset]) : null;
  return (
    <section
      aria-label="Withdraw from club wallet"
      className="basis-full min-w-0 space-y-3 rounded-lg border bg-slate-50 p-4 text-sm"
    >
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Withdraw on Polygon</h3>
        <Button size="sm" variant="ghost" onClick={close} disabled={busy}>
          Close
        </Button>
      </div>
      {w.error && <p role="alert">Could not verify your wallet. Refresh before continuing.</p>}
      {!snapshot && !w.error && <p>Checking your balances…</p>}
      {uncertain ? (
        <p role="status">
          Checking whether the withdrawal was submitted. If no transfer appears after refreshing,
          close and reopen this panel to check your wallet before trying again.
        </p>
      ) : (
        latest && (
          <div role="status" className="space-y-1">
            <p>
              {latest.status === 'CONFIRMED'
                ? 'Withdrawal confirmed'
                : latest.status === 'FAILED'
                  ? 'Withdrawal failed'
                  : 'Awaiting Polygon confirmation'}{' '}
              · {units(latest.amount)} {latest.asset}
            </p>
            <p className="break-all font-mono text-xs">To {latest.destination}</p>
            {latest.txHash && (
              <a
                className="underline"
                href={getExplorerTxUrl(latest.txHash)}
                target="_blank"
                rel="noreferrer"
              >
                View transaction
              </a>
            )}
          </div>
        )
      )}
      {snapshot?.redemptionInProgress && !pending && (
        <p role="status">
          A redemption is in progress. Withdrawal availability will refresh automatically.
        </p>
      )}
      {snapshot &&
        !snapshot.redemptionInProgress &&
        !uncertain &&
        (step.tag === 'edit' || step.tag === 'tracking') &&
        !pending && (
          <div className="space-y-3">
            <div className="flex gap-2">
              {(['pUSD', 'USDC.e'] as const).map((token) => (
                <Button
                  key={token}
                  size="sm"
                  variant={token === asset ? 'default' : 'outline'}
                  aria-pressed={token === asset}
                  onClick={() => {
                    w.setAsset(token);
                    w.setInput('');
                  }}
                >
                  {token}
                </Button>
              ))}
            </div>
            <label className="block">
              Amount in {asset}
              <div className="mt-1 flex gap-2">
                <Input
                  value={w.input}
                  inputMode="decimal"
                  placeholder="0.00"
                  onChange={(e) => w.setInput(e.target.value)}
                />
                <Button variant="outline" onClick={() => w.setInput(amount ?? '')}>
                  Max
                </Button>
              </div>
            </label>
            <p className="text-xs text-muted-foreground">
              {amount} {asset} available after pending commitments. You’ll receive this token on
              Polygon without conversion.
            </p>
            {snapshot.primary ? (
              <p className="break-all">Primary address · {snapshot.primary}</p>
            ) : (
              <p>
                The first address you confirm becomes your primary withdrawal address across all
                clubs. Connect a personal wallet you control.
              </p>
            )}
            <Button size="sm" onClick={() => void w.review()} disabled={!w.sufficient || !!w.error}>
              Connect receiving wallet
            </Button>
          </div>
        )}
      {pending &&
        !snapshot?.redemptionInProgress &&
        w.canRetry &&
        !w.error &&
        (step.tag === 'edit' || step.tag === 'tracking') && (
          <Button size="sm" variant="outline" onClick={() => void w.review()}>
            Review same transfer again
          </Button>
        )}
      {(step.tag === 'review' || step.tag === 'google') && (
        <div className="space-y-3">
          <p className="font-medium">
            Send {units(step.plan.amount)} {step.plan.asset} to
          </p>
          <p className="break-all font-mono text-xs">{step.plan.destination}</p>
          {!snapshot?.primary && <p>This sets your primary address for every club.</p>}
          {step.retry && <p>This signs the original transfer again with the same Safe nonce.</p>}
          {step.tag === 'review' ? (
            <>
              <p>
                Sign a message in the receiving wallet to verify this address. You’ll then confirm
                with Google to send funds.
              </p>
              <Button size="sm" onClick={() => void w.sign()}>
                Verify receiving address
              </Button>
            </>
          ) : (
            <>
              <p>
                Continue with your linked Google account to authorize this transfer through Turnkey.
                The transfer is irreversible.
              </p>
              <GoogleConfirmation nonce={step.challenge.nonce} confirm={w.confirm} />
            </>
          )}
          <Button variant="ghost" size="sm" onClick={() => w.reset()}>
            Cancel
          </Button>
        </div>
      )}
      {busy && (
        <p role="status">
          {step.tag === 'sending' ? 'Submitting withdrawal…' : 'Check your receiving wallet…'}
        </p>
      )}
      {step.tag === 'edit' && step.error && (
        <p role="alert" className="text-destructive">
          {step.error}
        </p>
      )}
      {(pending || uncertain || w.error || (step.tag === 'edit' && step.error)) && !busy && (
        <Button size="sm" variant="outline" onClick={w.refresh}>
          Refresh status
        </Button>
      )}
    </section>
  );
}
