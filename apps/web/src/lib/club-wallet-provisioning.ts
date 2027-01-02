import { BuilderConfig } from '@polymarket/builder-signing-sdk';
import { ClobClient, SignatureTypeV2 } from '@polymarket/clob-client-v2';
import { RelayClient } from '@polymarket/builder-relayer-client';
import { getContractConfig } from '@polymarket/builder-relayer-client/dist/config';
import { deriveSafe } from '@polymarket/builder-relayer-client/dist/builder/derive';
import { utils as ethersUtils } from 'ethers';
import { createWalletClient, hashMessage, hashTypedData, http, type Address } from 'viem';
import { toAccount } from 'viem/accounts';
import { polygon, polygonAmoy } from 'viem/chains';
import { POLYMARKET_CHAIN_ID, POLYMARKET_CLOB_URL } from '@/lib/polymarket';
import { buildApprovalTransactions, readTradingStatus } from './polymarket-collateral';
import { isRedemptionApproved, redemptionApprovalTransaction } from './club-redemption';
import { signDigestWithTurnkey } from '@/lib/turnkey-server';

const addressPattern = /^0x[a-fA-F0-9]{40}$/;

type TurnkeyRelaySignerInput = {
  organizationId: string;
  walletAccountId: string;
  walletAddress: Address;
};

export type ClubWalletProvisioningResult = {
  polymarketSafeAddress: Address;
  polymarketApiKeyId: string;
  polymarketApiSecret: string;
  polymarketApiPassphrase: string;
  approvalsReady: boolean;
  approvalTxHashes: string[];
};

function normalizeAddress(address: string): Address {
  const normalized = address.trim().toLowerCase();
  if (!addressPattern.test(normalized)) {
    throw new Error(`Invalid address: ${address}`);
  }
  return normalized as Address;
}

function getSignWithCandidates(walletAddress: Address, walletAccountId: string): string[] {
  const checksummedAddress = (() => {
    try {
      return ethersUtils.getAddress(walletAddress);
    } catch {
      return walletAddress;
    }
  })();
  return Array.from(new Set([checksummedAddress, walletAddress, walletAccountId]));
}

export function getRelayerUrl(): string {
  const relayerUrl = process.env.POLYMARKET_RELAYER_URL?.trim();
  if (!relayerUrl) {
    throw new Error('POLYMARKET_RELAYER_URL is required');
  }
  const endpoint = new URL(relayerUrl);
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error('Invalid relay service URL');
  return relayerUrl;
}

export function getBuilderConfig(): BuilderConfig {
  const key = process.env.POLY_BUILDER_API_KEY;
  const secret = process.env.POLY_BUILDER_SECRET;
  const passphrase = process.env.POLY_BUILDER_PASSPHRASE;

  if (!key || !secret || !passphrase) {
    throw new Error(
      'POLY_BUILDER_API_KEY, POLY_BUILDER_SECRET, and POLY_BUILDER_PASSPHRASE are required'
    );
  }

  return new BuilderConfig({
    localBuilderCreds: {
      key,
      secret,
      passphrase,
    },
  });
}

function getTransport() {
  if (POLYMARKET_CHAIN_ID === polygon.id) {
    const rpcUrl = process.env.POLYGON_RPC_URL || process.env.NEXT_PUBLIC_POLYGON_RPC_URL;
    return rpcUrl ? http(rpcUrl) : http();
  }

  if (POLYMARKET_CHAIN_ID === polygonAmoy.id) {
    const rpcUrl = process.env.AMOY_RPC_URL || process.env.NEXT_PUBLIC_AMOY_RPC_URL;
    return rpcUrl ? http(rpcUrl) : http();
  }

  throw new Error(`Unsupported chain id ${POLYMARKET_CHAIN_ID}`);
}

function getChain() {
  if (POLYMARKET_CHAIN_ID === polygon.id) return polygon;
  if (POLYMARKET_CHAIN_ID === polygonAmoy.id) return polygonAmoy;
  throw new Error(`Unsupported chain id ${POLYMARKET_CHAIN_ID}`);
}

function createTurnkeyViemAccount(input: TurnkeyRelaySignerInput) {
  const signWithCandidates = getSignWithCandidates(input.walletAddress, input.walletAccountId);
  return toAccount({
    address: input.walletAddress,
    signMessage: async ({ message }) => {
      const digest = hashMessage(message);
      return signDigestWithTurnkey({
        organizationId: input.organizationId,
        signWithCandidates,
        digestHex: digest,
      });
    },
    signTypedData: async (typedData) => {
      const digest = hashTypedData(typedData as Parameters<typeof hashTypedData>[0]);
      return signDigestWithTurnkey({
        organizationId: input.organizationId,
        signWithCandidates,
        digestHex: digest,
      });
    },
    signTransaction: async () => {
      throw new Error('Turnkey relay account does not support signTransaction');
    },
  });
}

function createRelayClient(input: TurnkeyRelaySignerInput) {
  const account = createTurnkeyViemAccount(input);
  const walletClient = createWalletClient({
    account,
    chain: getChain(),
    transport: getTransport(),
  });
  const relay = new RelayClient(
    getRelayerUrl(),
    POLYMARKET_CHAIN_ID,
    walletClient,
    getBuilderConfig()
  );
  relay.httpClient.instance.defaults.maxRedirects = 0;
  relay.httpClient.instance.defaults.timeout = 8000;
  return relay;
}

export async function ensureClubWalletSafeAddress(
  input: TurnkeyRelaySignerInput
): Promise<Address> {
  const relayClient = createRelayClient(input);
  const contractConfig = getContractConfig(POLYMARKET_CHAIN_ID);
  const safeAddress = normalizeAddress(
    deriveSafe(input.walletAddress, contractConfig.SafeContracts.SafeFactory)
  );

  const isDeployed = await relayClient.getDeployed(safeAddress);
  if (!isDeployed) {
    const deployResponse = await relayClient.deploy();
    const deployment = await deployResponse.wait();
    if (!deployment) {
      throw new Error('Safe deployment failed');
    }
  }

  return safeAddress;
}

function assertClubSafe(input: TurnkeyRelaySignerInput & { safeAddress: Address }) {
  const factory = getContractConfig(POLYMARKET_CHAIN_ID).SafeContracts.SafeFactory;
  const derived = deriveSafe(input.walletAddress, factory);
  if (
    POLYMARKET_CHAIN_ID !== polygon.id ||
    normalizeAddress(derived) !== normalizeAddress(input.safeAddress)
  ) {
    throw new Error('Invalid club Safe');
  }
}

export async function approveClubRedemption(
  input: TurnkeyRelaySignerInput & { safeAddress: Address }
) {
  assertClubSafe(input);
  if (await isRedemptionApproved(input.safeAddress)) return;
  const response = await createRelayClient(input).execute(
    [redemptionApprovalTransaction()],
    'club-wallet-redemption-approval'
  );
  if (!(await response.wait()) || !(await isRedemptionApproved(input.safeAddress))) {
    throw new Error('Could not verify redemption approval');
  }
}

export async function ensureClubWalletApprovals(
  input: TurnkeyRelaySignerInput & { safeAddress: Address }
) {
  assertClubSafe(input);
  const approvalStatus = await readTradingStatus(input.safeAddress);
  if (approvalStatus.ready) {
    return { approvalTxHashes: [] as string[], approvalStatus };
  }

  const relayClient = createRelayClient(input);
  const txs = buildApprovalTransactions(approvalStatus);
  const response = await relayClient.execute(txs, 'club-wallet-approvals');
  const result = await response.wait();
  if (!result) {
    throw new Error('Polymarket approval relay transaction failed');
  }

  const refreshedStatus = await readTradingStatus(input.safeAddress);
  return {
    approvalTxHashes: [response.transactionHash, result.transactionHash].filter(Boolean),
    approvalStatus: refreshedStatus,
  };
}

export async function deriveClubWalletPolymarketCreds(
  input: TurnkeyRelaySignerInput & { safeAddress: Address }
) {
  assertClubSafe(input);
  const signer = createWalletClient({
    account: createTurnkeyViemAccount(input),
    chain: getChain(),
    transport: getTransport(),
  });
  const clobClient = new ClobClient({
    host: POLYMARKET_CLOB_URL,
    chain: POLYMARKET_CHAIN_ID,
    signer,
    signatureType: SignatureTypeV2.POLY_GNOSIS_SAFE,
    funderAddress: input.safeAddress,
  });

  const creds = await clobClient.createOrDeriveApiKey();
  if (!creds.key || !creds.secret || !creds.passphrase) {
    throw new Error('Polymarket API key derivation returned incomplete credentials');
  }

  return {
    polymarketApiKeyId: creds.key,
    polymarketApiSecret: creds.secret,
    polymarketApiPassphrase: creds.passphrase,
  };
}

export async function provisionClubWallet(
  input: TurnkeyRelaySignerInput
): Promise<ClubWalletProvisioningResult> {
  const safeAddress = await ensureClubWalletSafeAddress(input);
  const { approvalStatus, approvalTxHashes } = await ensureClubWalletApprovals({
    ...input,
    safeAddress,
  });

  if (!approvalStatus.ready) {
    throw new Error('Polymarket approvals are still incomplete after relay execution');
  }

  const creds = await deriveClubWalletPolymarketCreds({
    ...input,
    safeAddress,
  });

  return {
    polymarketSafeAddress: safeAddress,
    ...creds,
    approvalsReady: approvalStatus.ready,
    approvalTxHashes,
  };
}
