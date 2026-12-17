import { useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import { parsePusd } from '@/lib/stake-budget';
import { refreshClubBalances } from '@/lib/refresh-club-balances';
import { confirmReceivingWallet, receivingWallet } from '@/lib/withdrawal-signer';
import {
  withdrawalPayload,
  type WithdrawalAsset,
  type WithdrawalPlan,
  type WithdrawalSnapshot,
  type WithdrawalRecord,
} from '@/lib/withdrawal';
import { ApiError, useApi } from './use-api';

type Review = { plan: WithdrawalPlan; retry: boolean };
type Step =
  | { tag: 'edit'; error?: string }
  | { tag: 'connecting' }
  | ({ tag: 'review' } & Review)
  | { tag: 'signing' }
  | ({ tag: 'google'; challenge: Awaited<ReturnType<typeof confirmReceivingWallet>> } & Review)
  | { tag: 'sending' }
  | { tag: 'tracking'; id: string };

export function useWithdrawal(slug: string, walletId: string) {
  const { user, fetch } = useApi();
  const { mutate } = useSWRConfig();
  const [step, set] = useState<Step>({ tag: 'edit' });
  const [asset, setAsset] = useState<WithdrawalAsset>('pUSD');
  const [input, setInput] = useState('');
  const url = '/api/clubs/' + encodeURIComponent(slug) + '/wallet/withdraw';
  const snapshotForOwner = async () => {
    const { data } = await fetch<ApiResponse<WithdrawalSnapshot>>(url, { cache: 'no-store' });
    if (!data || data.walletId !== walletId || data.organizationId !== user?.turnkeySubOrgId)
      throw new Error('The signed-in wallet changed. Reload the page.');
    return data;
  };
  const query = useSWR(user ? [url, user.id, walletId] : null, snapshotForOwner, {
    refreshInterval: (data) =>
      data?.redemptionInProgress ||
      data?.latest?.status === 'PENDING' ||
      (step.tag === 'tracking' && data?.latest?.id !== step.id)
        ? 10_000
        : 0,
    onSuccess: (data) => {
      if (
        data.latest &&
        data.latest.status !== 'PENDING' &&
        (step.tag === 'tracking' || query.data?.latest?.status === 'PENDING')
      )
        void refreshClubBalances(mutate, slug);
    },
  });
  const snapshot = query.data;
  const latest = snapshot?.latest;
  const pending = latest?.status === 'PENDING' ? latest : null;
  const parsed = parsePusd(input);
  const sufficient =
    snapshot && parsed !== null && parsed > 0n && parsed <= BigInt(snapshot.available[asset]);
  const canRetry = snapshot?.retryAvailable === true;
  function reset(error?: string) {
    set({ tag: 'edit', error });
  }
  async function review() {
    if (
      !snapshot ||
      snapshot.redemptionInProgress ||
      query.error ||
      !user ||
      (pending ? !canRetry : !sufficient)
    )
      return;
    set({ tag: 'connecting' });
    try {
      const { destination } = await receivingWallet(snapshot.primary);
      const current = await query.mutate();
      if (current?.redemptionInProgress) return reset();
      if (
        !current ||
        current.walletId !== walletId ||
        current.nonce !== snapshot.nonce ||
        (current.primary && current.primary.toLowerCase() !== destination.toLowerCase()) ||
        (current.latest?.status === 'PENDING' ? current.latest.id : null) !== (pending?.id ?? null)
      )
        throw new Error('Your wallet changed. Refresh before continuing.');
      if (pending && pending.asset !== 'pUSD' && pending.asset !== 'USDC.e')
        throw new Error('Unknown asset.');
      const plan: WithdrawalPlan = {
        walletId,
        safe: current.safe,
        owner: current.owner,
        organizationId: current.organizationId,
        asset: pending ? (pending.asset as WithdrawalAsset) : asset,
        amount: pending?.amount ?? String(parsed),
        destination,
        nonce: current.nonce,
        timestampMs: String(Date.now()),
      };
      if (
        pending
          ? withdrawalPayload(plan).id !== pending.id
          : BigInt(plan.amount) > BigInt(current.available[asset])
      )
        throw new Error('Your available funds changed. Check the details again.');
      set({ tag: 'review', plan, retry: !!pending });
    } catch (e) {
      reset(e instanceof Error ? e.message : 'Unable to connect your receiving wallet.');
    }
  }
  async function sign() {
    if (step.tag !== 'review') return;
    set({ tag: 'signing' });
    try {
      const challenge = await confirmReceivingWallet(step.plan);
      set({ ...step, tag: 'google', challenge });
    } catch {
      reset('The wallet did not confirm. No withdrawal was submitted.');
    }
  }
  async function confirm(oidcToken: string) {
    if (step.tag !== 'google') return;
    const { plan, challenge, retry } = step;
    if (!oidcToken || Math.abs(Date.now() - Number(plan.timestampMs)) > 300_000)
      return reset('Confirmation expired. Review the withdrawal again.');
    const { walletId, nonce, asset, amount, destination, timestampMs } = plan;
    set({ tag: 'sending' });
    const id = withdrawalPayload(plan).id;
    try {
      const result = await fetch<ApiResponse<WithdrawalRecord>>(url, {
        method: 'POST',
        body: JSON.stringify({
          walletId,
          nonce,
          asset,
          amount,
          destination,
          timestampMs,
          ...(retry ? { retry: true } : {}),
          proof: { ...challenge.proof, oidcToken },
        }),
      });
      if (result.data?.id !== id) throw new Error('Withdrawal status unavailable.');
      set({ tag: 'tracking', id });
      setInput('');
    } catch (e) {
      // The POST may have reached the server even if the response was lost.
      if (e instanceof ApiError && e.status < 500) reset(e.message);
      else set({ tag: 'tracking', id });
    }
    void query.mutate().catch(() => undefined);
  }
  return {
    step,
    asset,
    input,
    setInput,
    setAsset,
    snapshot,
    pending,
    latest,
    canRetry,
    sufficient,
    reset,
    review,
    sign,
    confirm,
    refresh: () => void query.mutate().catch(() => undefined),
    error: query.error as Error | undefined,
  };
}
