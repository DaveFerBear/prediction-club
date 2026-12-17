import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  hashMessage,
  sha256,
  stringToHex,
  hashTypedData,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';

export const withdrawalTokens = { pUSD: contracts.pUsd, 'USDC.e': contracts.usdcE };
export type WithdrawalAsset = keyof typeof withdrawalTokens;

export type WithdrawalPlan = {
  walletId: string;
  safe: Address;
  owner: Address;
  organizationId: string;
  asset: WithdrawalAsset;
  amount: string;
  destination: Address;
  nonce: string;
  timestampMs: string;
};

export type WithdrawalProof = {
  publicKey: string;
  identitySignature: string;
  signingSignature: string;
  destinationSignature: Hex;
  oidcToken: string;
};

export type WithdrawalRecord = {
  id: string;
  amount: string;
  asset: string;
  destination: string;
  status: 'PENDING' | 'CONFIRMED' | 'FAILED';
  txHash: string | null;
  submittedAt: string;
  nonce: string;
};

export type WithdrawalSnapshot = Pick<
  WithdrawalPlan,
  'walletId' | 'safe' | 'owner' | 'organizationId' | 'nonce'
> & {
  primary: string | null;
  available: Record<WithdrawalAsset, string>;
  latest: WithdrawalRecord | null;
  redemptionInProgress: boolean;
  retryAvailable: boolean;
};

// The only permitted Safe action is a direct Polygon token transfer. Bind both
// the receiving wallet and the Turnkey signer to the same amount, Safe and nonce.
export function withdrawalPayload(plan: WithdrawalPlan) {
  const to = withdrawalTokens[plan.asset];
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [plan.destination, BigInt(plan.amount)],
  });
  const id = hashTypedData({
    primaryType: 'SafeTx',
    domain: { chainId: 137, verifyingContract: plan.safe },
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
      value: 0n,
      data,
      operation: 0,
      safeTxGas: 0n,
      baseGas: 0n,
      gasPrice: 0n,
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
      nonce: BigInt(plan.nonce),
    },
  });
  const message = [
    'Prediction Club withdrawal on Polygon',
    'Receive ' + formatUnits(BigInt(plan.amount), 6) + ' ' + plan.asset,
    'From Safe ' + plan.safe,
    'Primary withdrawal address ' + plan.destination,
    'Safe transaction ' + id,
    'Confirmation time ' + plan.timestampMs,
  ].join('\n');
  const identity = { organizationId: plan.organizationId };
  const signing = {
    type: 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2',
    timestampMs: plan.timestampMs,
    ...identity,
    parameters: {
      signWith: plan.owner,
      payload: hashMessage({ raw: id }).slice(2),
      encoding: 'PAYLOAD_ENCODING_HEXADECIMAL',
      hashFunction: 'HASH_FUNCTION_NO_OP',
    },
  };
  return { id, to, data, message, identity, signing };
}
export function withdrawalNonce(publicKey: string) {
  return sha256(stringToHex(publicKey)).slice(2);
}
