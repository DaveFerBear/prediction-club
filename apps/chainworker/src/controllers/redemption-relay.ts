import type { RelayClient } from '@polymarket/builder-relayer-client';
import { deriveSafe } from '@polymarket/builder-relayer-client/dist/builder/derive';
import { getContractConfig } from '@polymarket/builder-relayer-client/dist/config';
import { splitAndPackSig } from '@polymarket/builder-relayer-client/dist/utils';
import {
  hashTypedData,
  isAddress,
  isAddressEqual,
  isHex,
  recoverMessageAddress,
  zeroAddress,
  type Address,
} from 'viem';
import { polygon } from 'viem/chains';
import { redemptionCall, type RedemptionTarget } from './ctf-redemption';

// Separate reversible preparation from the single broadcast. The SDK's
// execute() signs and logs the entire payload before attempting the POST.
export async function prepareRedemption(
  relay: RelayClient,
  safe: Address,
  conditionId: string,
  target: RedemptionTarget,
  nonce: bigint,
  metadata: string
) {
  const url = new URL(relay.relayerUrl);
  if (
    !relay.signer ||
    !relay.builderConfig ||
    relay.chainId !== polygon.id ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid redemption relay configuration');
  const owner = await relay.signer.getAddress();
  const factory = getContractConfig(polygon.id).SafeContracts.SafeFactory;
  if (!isAddress(owner) || !isAddressEqual(deriveSafe(owner, factory) as Address, safe))
    throw new Error('Redemption signer does not own this Safe');

  // Reconstruct the only permitted call locally. Never sign a digest, target,
  // gas refund, calldata or nonce supplied by the relayer or a market API.
  const { to, data } = redemptionCall(conditionId, target);
  const safeHash = hashTypedData({
    primaryType: 'SafeTx',
    domain: { chainId: polygon.id, verifyingContract: safe },
    types: {
      SafeTx: [
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' },
        { name: 'operation', type: 'uint8' },
        { name: 'safeTxGas', type: 'uint256' },
        { name: 'baseGas', type: 'uint256' },
        { name: 'gasPrice', type: 'uint256' },
        { name: 'gasToken', type: 'address' },
        { name: 'refundReceiver', type: 'address' },
        { name: 'nonce', type: 'uint256' },
      ],
    },
    message: {
      to,
      data,
      nonce,
      value: 0n,
      operation: 0,
      safeTxGas: 0n,
      baseGas: 0n,
      gasPrice: 0n,
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
    },
  });
  const signature = await relay.signer.signMessage(safeHash);
  if (
    !isHex(signature) ||
    !isAddressEqual(await recoverMessageAddress({ message: { raw: safeHash }, signature }), owner)
  )
    throw new Error('Unexpected redemption signer');

  const body = JSON.stringify({
    from: owner,
    to,
    proxyWallet: safe,
    data,
    nonce: nonce.toString(),
    metadata,
    signature: splitAndPackSig(signature),
    type: 'SAFE',
    signatureParams: {
      gasPrice: '0',
      operation: '0',
      safeTxnGas: '0',
      baseGas: '0',
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
    },
  });
  const headers = await relay.builderConfig.generateBuilderHeaders('POST', '/submit', body);
  if (!headers) throw new Error('Redemption builder authorization failed');
  // Invalid credentials can produce unusable header values. Validate those
  // before the non-retryable submission checkpoint.
  const requestHeaders = new Headers({ ...headers, 'Content-Type': 'application/json' });
  return {
    safeHash,
    async submit(): Promise<string> {
      const res = await fetch(new URL('/submit', url), {
        method: 'POST',
        headers: requestHeaders,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error('Unconfirmed redemption submission');
      const result = await res.json();
      if (!result || typeof result.transactionID !== 'string' || !result.transactionID)
        throw new Error('Ambiguous redemption submission');
      return result.transactionID;
    },
  };
}
