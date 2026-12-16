import { encodeFunctionData, erc20Abi, isAddress, parseUnits, type Address } from 'viem';
import { z } from 'zod';
import { getPusdTokenAddress, getTargetChainHex, POLYMARKET_CHAIN_ID } from './polymarket';

type Provider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
};

export const hashPattern = /^0x[a-fA-F0-9]{64}$/;
const pendingSchema = z.object({
  amount: z.string().regex(/^[1-9]\d*$/),
  // null means we asked for a signature but did not receive a definitive answer.
  txHash: z.string().regex(hashPattern).nullable(),
});
export type PendingDeposit = z.infer<typeof pendingSchema>;

export function depositKey(userId: string, slug: string) {
  return `pc:deposit:${POLYMARKET_CHAIN_ID}:${userId}:${slug}`;
}

export function readDeposit(key: string): PendingDeposit | null {
  const value = window.localStorage.getItem(key);
  return value === null ? null : pendingSchema.parse(JSON.parse(value));
}

export function saveDeposit(key: string, payment: PendingDeposit | null) {
  if (payment) window.localStorage.setItem(key, JSON.stringify(payment));
  else window.localStorage.removeItem(key);
}

// Never queue a second signature behind the first. Concurrent tabs share the
// checkpoint, and browsers with Web Locks can also serialize the wallet prompt.
export async function lockDeposit(key: string, run: () => Promise<void>) {
  if (!window.navigator?.locks) return run();
  await window.navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('A deposit is already in progress in another tab.');
    await run();
  });
}

export function prepareTransfer(amount: string, destination: string) {
  if (!isAddress(destination, { strict: false })) throw new Error('Invalid Safe address.');
  const token = getPusdTokenAddress();
  if (!token) throw new Error('pUSD is unavailable for this chain.');
  const trimmed = amount.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) throw new Error('Enter a valid pUSD amount.');
  const micros = parseUnits(trimmed, 6);
  if (micros <= 0n) throw new Error('Amount must be greater than zero.');
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [destination, micros],
  });
  return { to: token, data, value: '0x0', amount: micros.toString() };
}

export async function connectWallet() {
  const provider = (window as Window & { ethereum?: Provider }).ethereum;
  if (!provider) throw new Error('No browser wallet detected.');
  const accounts = (await provider.request({ method: 'eth_requestAccounts' })) as Address[];
  const from = accounts?.[0];
  if (!from || !isAddress(from, { strict: false })) throw new Error('No wallet account available.');
  return { provider, from };
}

export async function switchToPolygon(provider: Provider) {
  const chainId = getTargetChainHex();
  const current = () => provider.request({ method: 'eth_chainId' });
  if ((await current()) === chainId) return;
  await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
  if ((await current()) !== chainId) throw new Error('Switch to Polygon before depositing.');
}

export async function waitForReceipt(provider: Provider, txHash: string) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const receipt = await provider.request({
      method: 'eth_getTransactionReceipt',
      params: [txHash],
    });
    // The recording endpoint verifies the transaction and final status on Polygon.
    if (receipt) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error('Waiting for confirmation timed out.');
}
