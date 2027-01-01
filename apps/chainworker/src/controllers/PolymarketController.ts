import { authorizedBuyDigest, type BuyAuthorization } from './buy-authorization';
import { deriveSafe } from '@polymarket/builder-relayer-client/dist/builder/derive';
import { getContractConfig } from '@polymarket/builder-relayer-client/dist/config';
import { restrictClobTransport } from './clob-transport';
import { reconcileBuy } from './ctf-fill';
import { finalizedReceipt, validHash } from './finalized-receipt';
import { BuilderConfig } from '@polymarket/builder-signing-sdk';
import { RelayClient } from '@polymarket/builder-relayer-client';
import {
  ClobClient,
  SignatureTypeV2,
  type ApiKeyCreds,
  type ClobClientOptions,
} from '@polymarket/clob-client-v2';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import {
  assertCtfCondition,
  assertCtfOutcome,
  collateralSpenders,
  parseCtfMarket,
  type CtfMarket,
} from './ctf-market';
import { assertBuyScope, ClosedMarketError, scheduledPrincipal, submitCtfBuy } from './ctf-order';
import {
  redemptionCall,
  redemptionTarget,
  verifyV2Payout,
  verifyCtfPayout,
} from './ctf-redemption';
import { payoutForShares, type Redemption } from '../worker-state';
import { redeemViaRelay, verifyPosition } from './redemption-attempt';
import { assertSafeOwner } from './safe-owner';
import { createPrivateKey, createSign } from 'crypto';
import { utils } from 'ethers';
import {
  createPublicClient,
  createWalletClient,
  erc1155Abi,
  erc20Abi,
  hashMessage,
  http,
  isAddress,
  parseAbi,
  type Address,
} from 'viem';
import { toAccount } from 'viem/accounts';
import { polygon } from 'viem/chains';
import type {
  PendingRound,
  RoundMember,
  MemberOrder,
  MarketResolution as SettledMarketResolution,
} from '../types/chainworker-db';

const POLYMARKET_CLOB_URL = process.env.POLYMARKET_CLOB_URL || 'https://clob.polymarket.com';
const POLYMARKET_CHAIN_ID = Number(process.env.POLYMARKET_CHAIN_ID ?? 137);
const TURNKEY_BASE_URL = process.env.TURNKEY_API_BASE_URL || 'https://api.turnkey.com';
const TURNKEY_API_PUBLIC_KEY = process.env.TURNKEY_API_PUBLIC_KEY;
const TURNKEY_API_PRIVATE_KEY = process.env.TURNKEY_API_PRIVATE_KEY;
const POLY_BUILDER_API_KEY = process.env.POLY_BUILDER_API_KEY || '';
const POLY_BUILDER_SECRET = process.env.POLY_BUILDER_SECRET || '';
const POLY_BUILDER_PASSPHRASE = process.env.POLY_BUILDER_PASSPHRASE || '';
const DEBUG_TURNKEY = process.env.CHAINWORKER_DEBUG_TURNKEY === 'true';
const TURNKEY_SIGN_ACTIVITY_TYPE = 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2';
const builderCode = process.env.POLYMARKET_BUILDER_CODE?.trim();
const POLYMARKET_RELAYER_URL = process.env.POLYMARKET_RELAYER_URL?.trim() || '';
const P256_MODULUS = BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff');
const P256_A = P256_MODULUS - 3n;
const P256_B = BigInt('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b');

export type MarketResolution = { isResolved: boolean } & SettledMarketResolution;

type MarketResolutionDetails = MarketResolution & {
  protocol: CtfMarket['protocol'];
  tokens: CtfMarket['tokens'];
  winnerTokenId: string | null;
  negRisk: boolean;
};

function bufferToBase64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function stringToBase64Url(value: string): string {
  return bufferToBase64Url(Buffer.from(value, 'utf8'));
}

function hexToBuffer(value: string): Buffer {
  const sanitized = value.startsWith('0x') ? value.slice(2) : value;
  if (sanitized.length === 0 || sanitized.length % 2 !== 0 || /[^a-fA-F0-9]/u.test(sanitized)) {
    throw new Error('Invalid hex value');
  }
  return Buffer.from(sanitized, 'hex');
}

function bigintTo32Bytes(value: bigint): Buffer {
  const hex = value.toString(16).padStart(64, '0');
  return Buffer.from(hex, 'hex');
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let current = base % modulus;
  let exp = exponent;

  while (exp > 0n) {
    if ((exp & 1n) === 1n) {
      result = (result * current) % modulus;
    }
    current = (current * current) % modulus;
    exp >>= 1n;
  }

  return result;
}

function modSqrt(value: bigint, modulus: bigint): bigint {
  const q = (modulus + 1n) >> 2n;
  const root = modPow(value % modulus, q, modulus);
  if ((root * root) % modulus !== value % modulus) {
    throw new Error('Failed to compute modular square root');
  }
  return root;
}

function decodeCompressedP256PublicKey(compressedPublicKeyHex: string): { x: Buffer; y: Buffer } {
  const point = hexToBuffer(compressedPublicKeyHex);
  if (point.length !== 33) {
    throw new Error('Expected compressed P-256 public key');
  }

  const prefix = point[0];
  if (prefix !== 0x02 && prefix !== 0x03) {
    throw new Error('Invalid compressed public key prefix');
  }

  const x = BigInt(`0x${point.subarray(1).toString('hex')}`);
  const rhs = ((x * x + P256_A) * x + P256_B) % P256_MODULUS;
  let y = modSqrt(rhs, P256_MODULUS);
  const shouldBeOdd = prefix === 0x03;
  const isOdd = (y & 1n) === 1n;
  if (isOdd !== shouldBeOdd) {
    y = (P256_MODULUS - y) % P256_MODULUS;
  }

  return {
    x: bigintTo32Bytes(x),
    y: bigintTo32Bytes(y),
  };
}

function getTurnkeySigningKey() {
  if (!TURNKEY_API_PRIVATE_KEY || !TURNKEY_API_PUBLIC_KEY) {
    throw new Error('TURNKEY_API_PUBLIC_KEY and TURNKEY_API_PRIVATE_KEY are required');
  }

  if (TURNKEY_API_PRIVATE_KEY.includes('BEGIN')) {
    return createPrivateKey(TURNKEY_API_PRIVATE_KEY);
  }

  const privateKey = hexToBuffer(TURNKEY_API_PRIVATE_KEY);
  const { x, y } = decodeCompressedP256PublicKey(TURNKEY_API_PUBLIC_KEY);
  const jwk: import('crypto').JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    x: bufferToBase64Url(x),
    y: bufferToBase64Url(y),
    d: bufferToBase64Url(privateKey),
    ext: true,
    key_ops: ['sign'],
  };
  return createPrivateKey({ format: 'jwk', key: jwk });
}

function createTurnkeyStamp(payload: string): string {
  if (!TURNKEY_API_PUBLIC_KEY) {
    throw new Error('TURNKEY_API_PUBLIC_KEY is not configured');
  }

  const signer = createSign('sha256');
  signer.update(payload);
  signer.end();
  const signature = signer
    .sign({ key: getTurnkeySigningKey(), dsaEncoding: 'der' })
    .toString('hex');
  return stringToBase64Url(
    JSON.stringify({
      publicKey: TURNKEY_API_PUBLIC_KEY,
      scheme: 'SIGNATURE_SCHEME_TK_API_P256',
      signature,
    })
  );
}

function requireSecureEndpoint(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid authenticated service URL');
}

async function turnkeyPost<T>(path: string, body: Record<string, unknown>): Promise<T> {
  requireSecureEndpoint(TURNKEY_BASE_URL);
  const payload = JSON.stringify(body);
  const response = await fetch(`${TURNKEY_BASE_URL}${path}`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Stamp': createTurnkeyStamp(payload),
    },
    body: payload,
  });

  if (!response.ok) throw new Error(`Turnkey request failed (HTTP ${response.status})`);
  return response.json() as Promise<T>;
}

function deepFindStringValue(input: unknown, keyName: string): string | null {
  if (!input || typeof input !== 'object') return null;
  if (Array.isArray(input)) {
    for (const item of input) {
      const found = deepFindStringValue(item, keyName);
      if (found) return found;
    }
    return null;
  }

  const record = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key === keyName && typeof value === 'string' && value.length > 0) {
      return value;
    }
    const nested = deepFindStringValue(value, keyName);
    if (nested) return nested;
  }

  return null;
}

function deepFindObjectValue(input: unknown, keyName: string): Record<string, unknown> | null {
  if (!input || typeof input !== 'object') return null;
  if (Array.isArray(input)) {
    for (const item of input) {
      const found = deepFindObjectValue(item, keyName);
      if (found) return found;
    }
    return null;
  }

  const record = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key === keyName && value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    const nested = deepFindObjectValue(value, keyName);
    if (nested) return nested;
  }

  return null;
}

function deepFindNumericValue(input: unknown, keyName: string): number | null {
  if (!input || typeof input !== 'object') return null;
  if (Array.isArray(input)) {
    for (const item of input) {
      const found = deepFindNumericValue(item, keyName);
      if (found !== null) return found;
    }
    return null;
  }

  const record = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key === keyName && typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (key === keyName && typeof value === 'string' && value.length > 0) {
      const parsed =
        value.startsWith('0x') || value.startsWith('0X') ? parseInt(value, 16) : Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    const nested = deepFindNumericValue(value, keyName);
    if (nested !== null) return nested;
  }

  return null;
}

function normalizeAddress(address: string): string {
  return address.trim().toLowerCase();
}

function normalizeHex(value: string, expectedLength?: number): string {
  const raw = value.startsWith('0x') ? value.slice(2) : value;
  if (!/^[0-9a-fA-F]+$/u.test(raw)) {
    throw new Error('Invalid hex value in Turnkey signature');
  }
  const normalized = expectedLength ? raw.padStart(expectedLength, '0') : raw;
  return `0x${normalized.toLowerCase()}`;
}

function extractTurnkeySignature(response: unknown): string {
  const signRawPayloadResult = deepFindObjectValue(response, 'signRawPayloadResult');
  if (signRawPayloadResult) {
    const rRaw = deepFindStringValue(signRawPayloadResult, 'r');
    const sRaw = deepFindStringValue(signRawPayloadResult, 's');
    const vRaw = deepFindNumericValue(signRawPayloadResult, 'v');

    if (rRaw && sRaw && vRaw !== null) {
      const r = normalizeHex(rRaw, 64);
      const s = normalizeHex(sRaw, 64);
      const v = vRaw >= 27 ? vRaw : vRaw + 27;
      return utils.joinSignature({ r, s, v });
    }
  }

  const signature = deepFindStringValue(response, 'signature');
  if (signature && /^(0x)?[0-9a-fA-F]{130}$/u.test(signature)) {
    return normalizeHex(signature);
  }
  const rRaw = deepFindStringValue(response, 'r');
  const sRaw = deepFindStringValue(response, 's');
  const vRaw = deepFindNumericValue(response, 'v');

  if (!rRaw || !sRaw || vRaw === null) {
    throw new Error('Turnkey sign_raw_payload response missing signature fields');
  }

  const r = normalizeHex(rRaw, 64);
  const s = normalizeHex(sRaw, 64);
  const v = vRaw >= 27 ? vRaw : vRaw + 27;
  return utils.joinSignature({ r, s, v });
}

async function signDigestWithTurnkey(input: {
  organizationId: string;
  signWithCandidates: string[];
  digestHex: string;
}): Promise<string> {
  const payloadHex = input.digestHex.startsWith('0x') ? input.digestHex.slice(2) : input.digestHex;
  let lastError: unknown = null;
  for (const signWith of input.signWithCandidates) {
    const paramVariants: Array<Record<string, unknown>> = [
      {
        signWith,
        payload: payloadHex,
        encoding: 'PAYLOAD_ENCODING_HEXADECIMAL',
        hashFunction: 'HASH_FUNCTION_NO_OP',
      },
      {
        signWith,
        payload: `0x${payloadHex}`,
        encoding: 'PAYLOAD_ENCODING_HEXADECIMAL',
        hashFunction: 'HASH_FUNCTION_NO_OP',
      },
    ];

    for (const parameters of paramVariants) {
      try {
        const response = await turnkeyPost<Record<string, unknown>>(
          '/public/v1/submit/sign_raw_payload',
          {
            type: TURNKEY_SIGN_ACTIVITY_TYPE,
            timestampMs: Date.now().toString(),
            organizationId: input.organizationId,
            parameters,
          }
        );
        return extractTurnkeySignature(response);
      } catch (error) {
        lastError = error;
        if (DEBUG_TURNKEY) {
          console.warn('[chainworker] Turnkey sign attempt failed', {
            organizationId: input.organizationId,
            signWith,
            has0xPayload:
              typeof parameters.payload === 'string' && parameters.payload.startsWith('0x'),
            encodingField: 'encoding' in parameters ? 'encoding' : 'payloadEncoding',
            error: 'Signing request failed',
          });
        }
      }
    }
  }

  throw lastError ?? new Error('Turnkey sign_raw_payload failed');
}

class TurnkeySigner {
  orderDigest: string | null = null;
  constructor(
    private readonly organizationId: string,
    private readonly walletAccountId: string,
    private readonly walletAddress: string,
    private readonly buy?: BuyAuthorization
  ) {}

  async getAddress(): Promise<string> {
    return this.walletAddress;
  }

  async _signTypedData(
    domain: Parameters<typeof authorizedBuyDigest>[3],
    types: Record<string, Array<{ name: string; type: string }>>,
    value: Record<string, unknown>
  ): Promise<string> {
    const buy = this.buy;
    if (!buy || this.orderDigest) throw new Error('No unused buy authorization');
    const digest = authorizedBuyDigest(buy, this.walletAddress, builderCode, domain, types, value);
    this.orderDigest = digest;
    const checksummedAddress = (() => {
      try {
        return utils.getAddress(this.walletAddress);
      } catch {
        return this.walletAddress;
      }
    })();
    const signWithCandidates = Array.from(
      new Set([checksummedAddress, this.walletAddress, this.walletAccountId])
    );
    const signature = await signDigestWithTurnkey({
      organizationId: this.organizationId,
      signWithCandidates,
      digestHex: digest,
    });
    if (utils.recoverAddress(digest, signature).toLowerCase() !== this.walletAddress.toLowerCase())
      throw new Error('Order signed by unexpected wallet');
    return signature;
  }
}

function normalizeAddressValue(address: string): Address {
  const normalized = normalizeAddress(address);
  if (!isAddress(normalized)) throw new Error('Invalid wallet address');
  return normalized;
}

function getChain() {
  if (POLYMARKET_CHAIN_ID !== polygon.id) {
    throw new Error('CLOB V2 pUSD integration requires Polygon mainnet');
  }
  return polygon;
}

function getTransport() {
  const rpcUrl = process.env.POLYGON_RPC_URL || process.env.NEXT_PUBLIC_POLYGON_RPC_URL;
  return rpcUrl ? http(rpcUrl) : http();
}

function createPolymarketPublicClient() {
  return createPublicClient({
    chain: getChain(),
    transport: getTransport(),
  });
}

function createTurnkeyViemAccount(input: {
  organizationId: string;
  walletAccountId: string;
  walletAddress: Address;
}) {
  const checksummedAddress = (() => {
    try {
      return utils.getAddress(input.walletAddress);
    } catch {
      return input.walletAddress;
    }
  })();
  const signWithCandidates = Array.from(
    new Set([checksummedAddress, input.walletAddress, input.walletAccountId])
  );

  return toAccount({
    address: input.walletAddress,
    signMessage: async ({ message }) => {
      const digest = hashMessage(message);
      return signDigestWithTurnkey({
        organizationId: input.organizationId,
        signWithCandidates,
        digestHex: digest,
      }) as Promise<`0x${string}`>;
    },
    signTypedData: async () => {
      throw new Error('Turnkey redemption signer does not support typed data');
    },
    signTransaction: async () => {
      throw new Error('Turnkey relay account does not support signTransaction');
    },
  });
}

function createRelayClient(input: {
  organizationId: string;
  walletAccountId: string;
  walletAddress: Address;
}) {
  const url = new URL(POLYMARKET_RELAYER_URL);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Expected a secure redemption relay URL');

  const walletClient = createWalletClient({
    account: createTurnkeyViemAccount(input),
    chain: getChain(),
    transport: getTransport(),
  });

  const relay = new RelayClient(
    POLYMARKET_RELAYER_URL,
    POLYMARKET_CHAIN_ID,
    walletClient,
    new BuilderConfig({
      localBuilderCreds: {
        key: POLY_BUILDER_API_KEY,
        secret: POLY_BUILDER_SECRET,
        passphrase: POLY_BUILDER_PASSPHRASE,
      },
    })
  );
  // Relay status calls must neither forward builder headers to a new host
  // nor block all later wallets indefinitely.
  relay.httpClient.instance.defaults.maxRedirects = 0;
  relay.httpClient.instance.defaults.timeout = 8000;
  return relay;
}

async function fetchCtfMarket(
  conditionId: string,
  operation: 'buy' | 'settle'
): Promise<CtfMarket> {
  assertCtfCondition(conditionId);
  requireSecureEndpoint(POLYMARKET_CLOB_URL);
  // Bound resolution polling independently of the authenticated order client.
  const response = await fetch(`${POLYMARKET_CLOB_URL.replace(/\/$/, '')}/markets/${conditionId}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`CLOB market lookup failed (HTTP ${response.status})`);
  return parseCtfMarket(conditionId, await response.json(), operation);
}

async function checkTradeFunding(safe: Address, owner: Address, amount: bigint, market: CtfMarket) {
  const v2 = market.protocol === 'v2';
  const spenders = collateralSpenders(market);
  // Buying positions requires no SELL permission. Require the redemption
  // operator before acquiring a new position so that winnings can be claimed.
  const operators = v2
    ? [contracts.router]
    : [
        ...spenders,
        market.negRisk ? contracts.negRiskCollateralAdapter : contracts.collateralAdapter,
      ];
  const reads = [
    { address: contracts.pUsd, abi: erc20Abi, functionName: 'balanceOf', args: [safe] } as const,
    ...spenders.map(
      (spender) =>
        ({
          address: contracts.pUsd,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [safe, spender],
        }) as const
    ),
    ...operators.map(
      (operator) =>
        ({
          address: v2 ? contracts.positionManager : contracts.ctf,
          abi: erc1155Abi,
          functionName: 'isApprovedForAll',
          args: [safe, operator],
        }) as const
    ),
  ];
  const client = createPolymarketPublicClient();
  if ((await client.getChainId()) !== polygon.id) throw new Error('Unexpected Polygon chain');
  await assertSafeOwner(client, safe, owner);
  const [balance, ...approvals] = await client.multicall({
    allowFailure: false,
    contracts: reads,
  });
  if (typeof balance !== 'bigint' || balance < amount)
    throw new Error('Safe has insufficient pUSD for the requested order');
  if (approvals.some((value) => (typeof value === 'bigint' ? value < amount : !value))) {
    throw new Error('Safe requires trading or redemption approvals before buying');
  }
}

async function readPositionBalance(input: {
  walletAddress: Address;
  tokenId: string;
  protocol: CtfMarket['protocol'];
}): Promise<bigint> {
  return createPolymarketPublicClient().readContract({
    address: input.protocol === 'v2' ? contracts.positionManager : contracts.ctf,
    abi: erc1155Abi,
    functionName: 'balanceOf',
    args: [input.walletAddress, BigInt(input.tokenId)],
  });
}

function normalizeLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

export class PolymarketController {
  static missingMemberFields(member: RoundMember): string[] {
    const missing: string[] = [];
    if (!member.clubWallet) {
      missing.push('clubWallet');
      return missing;
    }
    if (member.clubWallet.isDisabled) {
      missing.push('clubWalletDisabled');
      return missing;
    }
    if (!member.user.turnkeySubOrgId) missing.push('turnkeySubOrgId');
    if (member.clubWallet.provisioningStatus !== 'READY') {
      missing.push(`clubWalletProvisioningStatus:${member.clubWallet.provisioningStatus}`);
    }
    if (!member.clubWallet.turnkeyWalletAccountId) missing.push('turnkeyWalletAccountId');
    if (!member.clubWallet.turnkeyWalletAddress) missing.push('turnkeyWalletAddress');
    if (!member.clubWallet.polymarketSafeAddress) missing.push('polymarketSafeAddress');
    if (!member.clubWallet.polymarketApiKeyId) missing.push('polymarketApiKeyId');
    if (!member.clubWallet.polymarketApiSecret) missing.push('polymarketApiSecret');
    if (!member.clubWallet.polymarketApiPassphrase) missing.push('polymarketApiPassphrase');
    return missing;
  }

  static buildClient(params: {
    signer: NonNullable<ClobClientOptions['signer']>;
    creds: ApiKeyCreds;
    funderAddress: string;
    scheduledMarket?: CtfMarket;
  }) {
    if (builderCode && !/^0x[0-9a-fA-F]{64}$/.test(builderCode)) {
      throw new Error('POLYMARKET_BUILDER_CODE must be a bytes32 hex string');
    }
    requireSecureEndpoint(POLYMARKET_CLOB_URL);
    return restrictClobTransport(
      new ClobClient({
        host: POLYMARKET_CLOB_URL,
        chain: getChain().id,
        signer: params.signer,
        creds: params.creds,
        signatureType: SignatureTypeV2.POLY_GNOSIS_SAFE,
        funderAddress: normalizeAddressValue(params.funderAddress),
        builderConfig: builderCode ? { builderCode } : undefined,
        throwOnError: true,
        retryOnError: false,
      }),
      params.scheduledMarket
    );
  }

  static buildTurnkeySigner(member: RoundMember, buy?: BuyAuthorization): TurnkeySigner {
    const clubWallet = member.clubWallet;
    if (!clubWallet || (buy && clubWallet.isDisabled)) {
      throw new Error(`Missing active club wallet for user ${member.userId}`);
    }
    if (!member.user.turnkeySubOrgId) {
      throw new Error(`Missing Turnkey sub-org for user ${member.userId}`);
    }

    return new TurnkeySigner(
      member.user.turnkeySubOrgId,
      clubWallet.turnkeyWalletAccountId,
      clubWallet.turnkeyWalletAddress,
      buy
    );
  }

  static getStoredPolymarketCreds(member: RoundMember): ApiKeyCreds {
    const clubWallet = member.clubWallet;
    if (
      !clubWallet?.polymarketApiKeyId ||
      !clubWallet?.polymarketApiSecret ||
      !clubWallet?.polymarketApiPassphrase
    ) {
      throw new Error(`Missing stored Polymarket creds for user ${member.userId}`);
    }

    return {
      key: clubWallet.polymarketApiKeyId,
      secret: clubWallet.polymarketApiSecret,
      passphrase: clubWallet.polymarketApiPassphrase,
    };
  }

  static getFunderAddress(member: RoundMember): string {
    const safeAddress = member.clubWallet?.polymarketSafeAddress;
    if (!safeAddress) {
      throw new Error(`Missing Polymarket Safe address for user ${member.userId}`);
    }
    return safeAddress;
  }

  static async fetchMarketResolutionDetails(conditionId: string): Promise<MarketResolutionDetails> {
    const market = await fetchCtfMarket(conditionId, 'settle');
    if (market.winner || market.split) {
      const first = market.winner ?? market.tokens[0];
      const other = market.tokens.find((token) => token.tokenId !== first.tokenId);
      if (!other) throw new Error('Missing opposite position');
      const client = createPolymarketPublicClient();
      if (market.protocol === 'v2') {
        await verifyV2Payout(
          client,
          conditionId,
          first.tokenId,
          other.tokenId,
          1_000_000n,
          market.split
        );
      } else {
        await verifyCtfPayout(
          client,
          conditionId,
          first.tokenId,
          market.negRisk,
          other.tokenId,
          market.split
        );
      }
    }
    return {
      protocol: market.protocol,
      isResolved: market.winner !== null || market.split === true,
      outcome: market.split ? '50/50' : (market.winner?.outcome ?? null),
      ...(market.split ? { split: true as const } : {}),
      resolvedAt: market.resolvedAt,
      winnerTokenId: market.winner?.tokenId ?? null,
      tokens: market.tokens,
      negRisk: market.negRisk,
    };
  }

  static async fetchMarketResolution(conditionId: string): Promise<MarketResolution> {
    const details = await this.fetchMarketResolutionDetails(conditionId);
    return {
      isResolved: details.isResolved,
      ...(details.split ? { split: true as const } : {}),
      outcome: details.outcome,
      resolvedAt: details.resolvedAt,
    };
  }

  static isWinningResolution(
    round: Pick<PendingRound, 'targetOutcome' | 'targetTokenId' | 'outcome' | 'status'>,
    resolution: MarketResolutionDetails
  ): boolean {
    if (
      !resolution.isResolved ||
      !resolution.outcome ||
      (resolution.split
        ? resolution.outcome !== '50/50' ||
          resolution.winnerTokenId !== null ||
          resolution.tokens.some((token) => token.winner)
        : !resolution.winnerTokenId || resolution.outcome === '50/50')
    ) {
      throw new Error('Cannot settle without a confirmed CLOB winner');
    }
    assertCtfOutcome(resolution.tokens, round.targetTokenId, round.targetOutcome);
    if (
      resolution.split &&
      round.outcome !== '50/50' &&
      !(round.status === 'SETTLED' && round.outcome === null)
    ) {
      throw new Error('Stored resolution does not confirm this split');
    }
    if (round.outcome && normalizeLabel(round.outcome) !== normalizeLabel(resolution.outcome)) {
      throw new Error('Stored resolution differs from the latest CLOB winner');
    }
    return resolution.split === true || resolution.winnerTokenId === round.targetTokenId;
  }

  static async getWinningPositionBalance(params: {
    round: Pick<PendingRound, 'targetTokenId'>;
    member: RoundMember;
    resolution: MarketResolutionDetails;
  }): Promise<bigint> {
    const safeAddress = normalizeAddressValue(this.getFunderAddress(params.member));
    // Both CTF index sets are swept in one call. On a split, the other
    // position also pays out, so it must never be credited to this round.
    if (params.resolution.split && params.resolution.protocol === 'v1') {
      const opposite = params.resolution.tokens.find(
        (t) => t.tokenId !== params.round.targetTokenId
      );
      if (
        !opposite ||
        (await readPositionBalance({
          walletAddress: safeAddress,
          tokenId: opposite.tokenId,
          protocol: 'v1',
        })) !== 0n
      )
        throw new Error('Ambiguous opposite position on split market');
    }
    return readPositionBalance({
      walletAddress: safeAddress,
      tokenId: params.round.targetTokenId,
      protocol: params.resolution.protocol,
    });
  }

  static async verifySavedRedemption(params: {
    round: PendingRound;
    member: RoundMember;
    resolution: MarketResolutionDetails;
    receipt: Redemption;
  }) {
    const { round, member, resolution, receipt } = params;
    const hash = receipt.redemptionTxHash;
    const safe = normalizeAddressValue(this.getFunderAddress(member));
    if (
      !validHash(hash) ||
      !this.isWinningResolution(round, resolution) ||
      (member.filledShares != null &&
        payoutForShares(BigInt(member.filledShares), !!resolution.split).toString() !==
          receipt.payoutAmount)
    )
      throw new Error('Unexpected saved redemption');
    const target = redemptionTarget(
      resolution,
      round.conditionId,
      round.targetTokenId,
      member.filledShares
    );
    const finalized = await finalizedReceipt(createPolymarketPublicClient(), hash);
    const actual = verifyPosition(
      finalized,
      {
        safe,
        tokenId: round.targetTokenId,
        amount: member.filledShares ?? (resolution.split ? null : receipt.payoutAmount),
        adapter: redemptionCall(round.conditionId, target).to,
      },
      resolution.split
    );
    if (actual.toString() !== receipt.payoutAmount)
      throw new Error('Saved payout differs from the receipt');
  }

  static async redeemWinningPosition(params: {
    round: PendingRound;
    member: RoundMember;
    resolution: MarketResolutionDetails;
  }): Promise<Redemption | null> {
    const { round, member, resolution } = params;
    if (!this.isWinningResolution(round, resolution)) {
      throw new Error('Cannot redeem a losing position');
    }
    const clubWallet = member.clubWallet;
    if (!clubWallet || clubWallet.isDisabled) {
      throw new Error(`Missing active club wallet for user ${member.userId}`);
    }
    if (!member.user.turnkeySubOrgId) {
      throw new Error(`Missing Turnkey sub-org for user ${member.userId}`);
    }

    const safeAddress = normalizeAddressValue(this.getFunderAddress(member));
    const walletAddress = normalizeAddressValue(clubWallet.turnkeyWalletAddress);
    if (round.status !== 'SETTLED' && (round.status !== 'RESOLVED' || round.settledAt)) {
      throw new Error('Cannot redeem a closed or unresolved round');
    }
    const publicClient = createPolymarketPublicClient();
    const target = redemptionTarget(
      resolution,
      round.conditionId,
      round.targetTokenId,
      member.filledShares
    );
    const call = redemptionCall(round.conditionId, target);
    let positionBalance: bigint | null = null;
    let nonce: bigint | null = null;
    if (member.redemptionAttempt == null) {
      const opposite = resolution.tokens.find((t) => t.tokenId !== round.targetTokenId);
      if (target.protocol === 'v2') {
        if (!opposite) throw new Error('Missing opposite V2 position');
        await verifyV2Payout(
          publicClient,
          round.conditionId,
          target.tokenId,
          opposite.tokenId,
          target.amount,
          resolution.split
        );
      } else {
        await verifyCtfPayout(
          publicClient,
          round.conditionId,
          round.targetTokenId,
          target.negRisk,
          resolution.split ? opposite?.tokenId : undefined,
          resolution.split
        );
      }
      positionBalance = await this.getWinningPositionBalance({ round, member, resolution });
      if (positionBalance <= 0n) {
        return null;
      }

      if (target.protocol === 'v2' && positionBalance !== target.amount)
        throw new Error('Safe position conflicts with confirmed shares');
      const approved = await publicClient.readContract({
        address: target.protocol === 'v2' ? contracts.positionManager : contracts.ctf,
        abi: erc1155Abi,
        functionName: 'isApprovedForAll',
        args: [safeAddress, call.to],
      });
      if (!approved)
        throw new Error(
          target.protocol === 'v2'
            ? 'Approve the V2 redemption Router in the club wallet'
            : 'Approve the pUSD redemption adapter in the club wallet'
        );

      // A reverting adapter call cannot justify signing or spending gas.
      await publicClient.call({ account: safeAddress, to: call.to, data: call.data });
      const [, currentNonce] = await Promise.all([
        assertSafeOwner(publicClient, safeAddress, walletAddress),
        publicClient.readContract({
          address: safeAddress,
          abi: parseAbi(['function nonce() view returns (uint256)']),
          functionName: 'nonce',
        }),
      ]);
      nonce = currentNonce;
    }

    const relayClient = createRelayClient({
      organizationId: member.user.turnkeySubOrgId,
      walletAccountId: clubWallet.turnkeyWalletAccountId,
      walletAddress,
    });
    return redeemViaRelay({
      round,
      member,
      safe: safeAddress,
      nonce,
      target,
      split: resolution.split,
      relay: relayClient,
      positionBalance,
      getReceipt: (hash) => finalizedReceipt(publicClient, hash),
    });
  }

  static async readOrderOutcome(round: PendingRound, member: RoundMember) {
    const safe = normalizeAddressValue(this.getFunderAddress(member));
    const client = this.buildClient({
      signer: this.buildTurnkeySigner(member),
      creds: this.getStoredPolymarketCreds(member),
      funderAddress: safe,
    });
    const polygonClient = createPolymarketPublicClient();
    return reconcileBuy(client, round, member, safe, (hash, status) =>
      finalizedReceipt(polygonClient, hash, status)
    );
  }

  static async placeMarketOrder(params: {
    conditionId: string;
    targetOutcome: string;
    tokenId: string;
    commitAmount: string;
    scheduled?: boolean;
    expectedProtocol?: CtfMarket['protocol'];
    member: RoundMember;
    beforeSubmit: (digest: string) => Promise<void>;
  }): Promise<MemberOrder> {
    const { tokenId, commitAmount, member } = params;
    const clubWallet = member.clubWallet;
    if (!clubWallet || clubWallet.isDisabled) {
      throw new Error(`Missing active club wallet for user ${member.userId}`);
    }
    const missing = this.missingMemberFields(member);
    if (missing.length > 0) {
      throw new Error(
        `Missing required Polymarket fields for user ${member.userId}: ${missing.join(', ')}`
      );
    }

    if (
      !/^\d+$/.test(commitAmount) ||
      !Number.isSafeInteger(Number(commitAmount)) ||
      BigInt(commitAmount) < 1_000_000n
    ) {
      throw new Error('Order amount must be at least 1 pUSD in integer base units');
    }
    const market = await fetchCtfMarket(params.conditionId, 'buy');
    assertBuyScope(market, BigInt(commitAmount), params.scheduled, params.expectedProtocol);
    assertCtfOutcome(market.tokens, tokenId, params.targetOutcome);
    if (market.closed) throw new ClosedMarketError();
    if (!market.acceptingOrders || market.tokens.some((token) => token.winner)) {
      throw new Error('CLOB market is not accepting orders');
    }
    const funderAddress = normalizeAddressValue(this.getFunderAddress(member));
    const owner = normalizeAddressValue(clubWallet.turnkeyWalletAddress);
    const expectedSafe = deriveSafe(owner, getContractConfig(polygon.id).SafeContracts.SafeFactory);
    if (expectedSafe.toLowerCase() !== funderAddress)
      throw new Error('Safe and signer do not match');
    await checkTradeFunding(funderAddress, owner, BigInt(commitAmount), market);
    const scheduledMarket = params.scheduled ? market : undefined;
    const signer = this.buildTurnkeySigner(member, {
      safe: funderAddress,
      tokenId,
      budget: scheduledMarket ? scheduledPrincipal : BigInt(commitAmount),
      negRisk: market.negRisk,
      ...(market.protocol === 'v2'
        ? { protocol: market.protocol, conditionId: market.conditionId }
        : { protocol: market.protocol }),
    });
    const clobClient = this.buildClient({
      signer,
      creds: this.getStoredPolymarketCreds(member),
      funderAddress,
      scheduledMarket,
    });
    return submitCtfBuy(clobClient, {
      tokenId,
      scheduledMarket,
      targetOutcome: params.targetOutcome,
      amount: Number(commitAmount) / 1_000_000,
      negRisk: market.negRisk,
      beforeSubmit: () => {
        if (!signer.orderDigest) throw new Error('Missing signed order hash');
        return params.beforeSubmit(signer.orderDigest);
      },
    });
  }
}
