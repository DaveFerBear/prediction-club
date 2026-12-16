'use client';

import { useRef, useState } from 'react';
import { useSWRConfig } from 'swr';
import type { ApiResponse } from '@prediction-club/shared';
import { ApiError, useApi } from './use-api';
import type { ClubWalletSummary } from './use-club-wallet';
import {
  connectWallet,
  depositKey,
  hashPattern,
  lockDeposit,
  prepareTransfer,
  readDeposit,
  saveDeposit,
  switchToPolygon,
  waitForReceipt,
  type PendingDeposit,
} from '@/lib/deposit-transfer';

type DepositState =
  | { tag: 'idle' }
  | { tag: 'connecting' | 'switching-chain' | 'submitting' | 'confirming' | 'recording' }
  | { tag: 'success'; txHash: string }
  | { tag: 'pending'; payment: PendingDeposit; message?: string }
  | { tag: 'error'; message: string };

type Send = { amount: string; clubWalletAddress: string };
type Command =
  | ({ type: 'send' } & Send)
  | { type: 'record'; hash?: string }
  | { type: 'cancel-unsigned' };
type DepositResponse = ApiResponse<{ txHash: string; recorded: boolean }>;

export function useClubWalletDeposit(slug: string) {
  const { fetch, user } = useApi();
  const { mutate } = useSWRConfig();
  const [state, setState] = useState<DepositState>({ tag: 'idle' });
  const inFlight = useRef(false);
  const key = user && depositKey(user.id, slug);
  const url = `/api/clubs/${slug}`;

  function restoreCheckpoint(message?: string) {
    if (!key) return;
    try {
      const payment = readDeposit(key);
      if (payment) setState({ tag: 'pending', payment, message });
      else if (message) setState({ tag: 'error', message });
      else setState({ tag: 'idle' });
    } catch {
      setState({
        tag: 'error',
        message: 'Unable to read pending transfers. Check browser storage.',
      });
    }
  }

  async function send(input: Send, storageKey: string) {
    const { amount, ...transfer } = prepareTransfer(input.amount, input.clubWalletAddress);
    setState({ tag: 'connecting' });
    const { provider, from } = await connectWallet();
    setState({ tag: 'switching-chain' });
    await switchToPolygon(provider);

    // Verify the live session and Safe after wallet interaction, bypassing stale UI data.
    const fresh = await fetch<ApiResponse<{ wallet: ClubWalletSummary | null }>>(`${url}/wallet`, {
      cache: 'no-store',
    });
    const wallet = fresh.data?.wallet;
    if (
      !fresh.success ||
      !wallet ||
      wallet.userId !== user?.id ||
      wallet.isDisabled ||
      wallet.provisioningStatus !== 'READY' ||
      wallet.walletAddress?.toLowerCase() !== input.clubWalletAddress.toLowerCase()
    ) {
      throw new Error('Your account or Safe changed. Refresh before depositing.');
    }

    // Leave a marker if the tab closes between signing and receiving the hash.
    if (readDeposit(storageKey)) throw new Error('A deposit is already in progress.');
    saveDeposit(storageKey, { amount, txHash: null });
    setState({ tag: 'submitting' });
    let txHash;
    try {
      txHash = await provider.request({
        method: 'eth_sendTransaction',
        params: [{ from, ...transfer }],
      });
    } catch (error) {
      // Only an explicit wallet rejection proves this request was not sent.
      if (error && typeof error === 'object' && 'code' in error && error.code === 4001) {
        saveDeposit(storageKey, null);
      }
      throw error;
    }
    if (typeof txHash !== 'string' || !hashPattern.test(txHash)) {
      throw new Error('The wallet did not return a transaction hash.');
    }
    const sent = { amount, txHash };
    saveDeposit(storageKey, sent);
    setState({ tag: 'confirming' });
    await waitForReceipt(provider, txHash);
    return sent;
  }

  // A retry can only record. It never requests another signature.
  async function record(storageKey: string, payment: PendingDeposit, recoveredHash?: string) {
    const txHash = payment.txHash ?? recoveredHash?.trim();
    if (!txHash || !hashPattern.test(txHash))
      throw new Error('Enter the Polygon transaction hash.');
    setState({ tag: 'recording' });
    const result = await fetch<DepositResponse>(`${url}/wallet/deposit`, {
      method: 'POST',
      body: JSON.stringify({ amount: payment.amount, txHash }),
    }).catch((error) => {
      if (error instanceof ApiError && error.code === 'DEPOSIT_REVERTED' && payment.txHash) {
        saveDeposit(storageKey, null);
      }
      throw error;
    });
    if (
      !result.success ||
      !result.data?.recorded ||
      result.data.txHash.toLowerCase() !== txHash.toLowerCase()
    ) {
      throw new Error('The deposit could not be verified.');
    }
    saveDeposit(storageKey, null);
    setState({ tag: 'success', txHash });
    void Promise.allSettled(
      [url, `${url}/wallet`, `${url}/balance`, '/api/user/balance'].map((k) => mutate(k))
    );
  }

  async function run(command: Command) {
    if (!user || !key || inFlight.current) return;
    inFlight.current = true;
    try {
      await lockDeposit(key, async () => {
        const saved = readDeposit(key);
        switch (command.type) {
          case 'send':
            if (saved) return setState({ tag: 'pending', payment: saved });
            return record(key, await send(command, key));
          case 'record':
            if (!saved) throw new Error('No pending transfer. Refresh your club balance.');
            return record(key, saved, command.hash);
          case 'cancel-unsigned':
            if (saved?.txHash) throw new Error('A transaction has already been sent.');
            saveDeposit(key, null);
            setState({ tag: 'idle' });
        }
      });
    } catch (error) {
      restoreCheckpoint(error instanceof Error ? error.message : 'Unable to process deposit.');
    } finally {
      inFlight.current = false;
    }
  }

  return {
    state,
    isBusy: ['connecting', 'switching-chain', 'submitting', 'confirming', 'recording'].includes(
      state.tag
    ),
    restore: () => {
      if (!inFlight.current) restoreCheckpoint();
    },
    submitDeposit: (input: Send) => run({ type: 'send', ...input }),
    retryDeposit: (hash?: string) => run({ type: 'record', hash }),
    cancelUnsigned: () => run({ type: 'cancel-unsigned' }),
  };
}
