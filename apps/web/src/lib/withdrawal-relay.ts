import { splitAndPackSig } from '@polymarket/builder-relayer-client/dist/utils';
import { deriveSafe } from '@polymarket/builder-relayer-client/dist/builder/derive';
import { getContractConfig } from '@polymarket/builder-relayer-client/dist/config';
import {
  erc20Abi,
  getAddress,
  isAddressEqual,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { getBuilderConfig, getRelayerUrl } from './club-wallet-provisioning';
import { createPolymarketPublicClient, POLYMARKET_CHAIN_ID } from './polymarket';
import { withdrawalTokens, withdrawalPayload, type WithdrawalPlan } from './withdrawal';

export function checkSafe(owner: Address, safe: Address) {
  const derived = getAddress(deriveSafe(owner, getContractConfig(137).SafeContracts.SafeFactory));
  return POLYMARKET_CHAIN_ID === 137 && isAddressEqual(derived, safe);
}

export async function readSafeFunds(safe: Address) {
  const client = createPolymarketPublicClient();
  if ((await client.getChainId()) !== 137) throw new Error('Unexpected chain');
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const balance = (address: Address) =>
    client.readContract({
      address,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [safe],
      blockNumber,
    });
  const [nonce, pUsd, legacy] = await Promise.all([
    client.readContract({
      address: safe,
      abi: parseAbi(['function nonce() view returns (uint256)']),
      functionName: 'nonce',
      blockNumber,
    }),
    balance(withdrawalTokens.pUSD),
    balance(withdrawalTokens['USDC.e']),
  ]);
  return {
    nonce: nonce.toString(),
    fromBlock: blockNumber,
    balances: { pUSD: pUsd, 'USDC.e': legacy },
  };
}

// Build the same single-call request as the pinned relayer SDK. Its execute()
// obtains a new nonce and signs internally. Neither is permitted on this path.
export async function prepareRelay(plan: WithdrawalPlan, signature: Hex) {
  const { id, to, data } = withdrawalPayload(plan);
  const body = JSON.stringify({
    from: plan.owner,
    to,
    proxyWallet: plan.safe,
    data,
    nonce: plan.nonce,
    signature: splitAndPackSig(signature),
    signatureParams: {
      gasPrice: '0',
      operation: '0',
      safeTxnGas: '0',
      baseGas: '0',
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
    },
    type: 'SAFE',
    metadata: 'withdrawal:' + id,
  });
  const url = new URL('/submit', getRelayerUrl());
  const headers = await getBuilderConfig().generateBuilderHeaders('POST', '/submit', body);
  if (!headers || url.protocol !== 'https:') throw new Error('Invalid relay configuration');
  return async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('Unconfirmed relay submission');
    const result = await response.json();
    return typeof result.transactionID === 'string' ? result.transactionID : null;
  };
}
