import { BuilderConfig } from '@polymarket/builder-signing-sdk';
import { RelayClient } from '@polymarket/builder-relayer-client';
import {
  ClobClient,
  SignatureTypeV2,
  type ApiKeyCreds,
  type ClobClientOptions,
} from '@polymarket/clob-client-v2';
import { POLYMARKET_CONTRACTS as contracts } from '@prediction-club/shared/polymarket-contracts';
import { assertCtfCondition, assertCtfOutcome, parseCtfMarket, type CtfMarket } from './ctf-market';
import { ClosedMarketError, submitCtfBuy } from './ctf-order';
import { ctfRedemption } from './ctf-redemption';
import { redeemViaRelay } from './redemption-attempt';
import { createPrivateKey, createSign } from 'crypto';
import { utils } from 'ethers';
import {
  createPublicClient,
  createWalletClient,
  erc1155Abi,
  erc20Abi,
  hashMessage,
  hashTypedData,
  http,
  isAddress,
  type Address,
} from 'viem';
import { toAccount } from 'viem/accounts';
import { polygon } from 'viem/chains';
import type {
  PendingRound,
  RoundMember,
  MemberPayout,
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
type TypedDataDomain = {
  name?: string;
  version?: string;
  chainId?: number;
  verifyingContract?: string;
  salt?: string;
};

const P256_MODULUS = BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff');
const P256_A = P256_MODULUS - 3n;
const P256_B = BigInt('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b');

export type MarketResolution = { isResolved: boolean } & SettledMarketResolution;

type RedemptionResult = {
  asset: 'pUSD';
  payoutAmount: string;
  redemptionTxHash: string;
  redeemedAt: Date;
};

type MarketResolutionDetails = MarketResolution & {
  tokens: CtfMarket['tokens'];
  winnerTokenId: string | null;
  negRisk: boolean;
};

const privateKeyIdByWalletKey = new Map<string, Promise<string>>();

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

function getErrorMessage(responseBody: unknown): string {
  if (!responseBody || typeof responseBody !== 'object') {
    return 'Unknown Turnkey error';
  }

  const candidate = responseBody as Record<string, unknown>;
  if (typeof candidate.error === 'string') return candidate.error;
  if (typeof candidate.message === 'string') return candidate.message;
  if (candidate.error && typeof candidate.error === 'object') {
    const nested = candidate.error as Record<string, unknown>;
    if (typeof nested.message === 'string') return nested.message;
  }
  return 'Unknown Turnkey error';
}

async function turnkeyPost<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const payload = JSON.stringify(body);
  const response = await fetch(`${TURNKEY_BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Stamp': createTurnkeyStamp(payload),
    },
    body: payload,
  });

  const json = (await response.json()) as unknown;
  if (!response.ok) {
    const message = getErrorMessage(json);
    throw new Error(`Turnkey request failed (${response.status}): ${message}`);
  }
  return json as T;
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

function collectObjects(input: unknown): Record<string, unknown>[] {
  if (!input || typeof input !== 'object') return [];
  if (Array.isArray(input)) {
    return input.flatMap((item) => collectObjects(item));
  }

  const record = input as Record<string, unknown>;
  const nested = Object.values(record).flatMap((value) => collectObjects(value));
  return [record, ...nested];
}

function collectAddresses(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  if (Array.isArray(input)) {
    return input.flatMap((item) => collectAddresses(item));
  }

  const record = input as Record<string, unknown>;
  const found: string[] = [];

  for (const [key, value] of Object.entries(record)) {
    if (key === 'address' && typeof value === 'string') {
      found.push(normalizeAddress(value));
      continue;
    }
    if (key === 'addresses') {
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (typeof entry === 'string') {
            found.push(normalizeAddress(entry));
          } else if (entry && typeof entry === 'object') {
            const nestedAddress = (entry as Record<string, unknown>).address;
            if (typeof nestedAddress === 'string') {
              found.push(normalizeAddress(nestedAddress));
            }
          }
        }
      }
      continue;
    }
    found.push(...collectAddresses(value));
  }

  return found;
}

function findPrivateKeyIdFromWalletAccounts(input: {
  response: unknown;
  walletAddress: string;
  walletAccountId: string;
}): string | null {
  const normalizedWalletAddress = normalizeAddress(input.walletAddress);
  for (const record of collectObjects(input.response)) {
    const privateKeyId = typeof record.privateKeyId === 'string' ? record.privateKeyId.trim() : '';
    if (!privateKeyId) continue;

    const recordWalletAccountId =
      typeof record.walletAccountId === 'string' ? record.walletAccountId.trim() : '';
    if (recordWalletAccountId && recordWalletAccountId === input.walletAccountId) {
      return privateKeyId;
    }

    const addresses = collectAddresses(record);
    if (addresses.includes(normalizedWalletAddress)) {
      return privateKeyId;
    }
  }
  return null;
}

function findPrivateKeyIdFromPrivateKeys(input: {
  response: unknown;
  walletAddress: string;
  walletAccountId: string;
}): string | null {
  const normalizedWalletAddress = normalizeAddress(input.walletAddress);
  for (const record of collectObjects(input.response)) {
    const privateKeyId = typeof record.privateKeyId === 'string' ? record.privateKeyId.trim() : '';
    if (!privateKeyId) continue;

    const recordWalletAccountId =
      typeof record.walletAccountId === 'string' ? record.walletAccountId.trim() : '';
    if (recordWalletAccountId && recordWalletAccountId === input.walletAccountId) {
      return privateKeyId;
    }

    const addresses = collectAddresses(record);
    if (addresses.includes(normalizedWalletAddress)) {
      return privateKeyId;
    }
  }
  return null;
}

async function resolvePrivateKeyId(input: {
  organizationId: string;
  walletAddress: string;
  walletAccountId: string;
}): Promise<string> {
  const cacheKey = `${input.organizationId}:${normalizeAddress(input.walletAddress)}`;
  const cached = privateKeyIdByWalletKey.get(cacheKey);
  if (cached) return cached;

  const resolver = (async () => {
    const walletAccountsResponse = await turnkeyPost<Record<string, unknown>>(
      '/public/v1/query/list_wallet_accounts',
      {
        organizationId: input.organizationId,
      }
    );
    const fromWalletAccounts = findPrivateKeyIdFromWalletAccounts({
      response: walletAccountsResponse,
      walletAddress: input.walletAddress,
      walletAccountId: input.walletAccountId,
    });
    if (fromWalletAccounts) return fromWalletAccounts;

    const privateKeysResponse = await turnkeyPost<Record<string, unknown>>(
      '/public/v1/query/list_private_keys',
      {
        organizationId: input.organizationId,
      }
    );
    const fromPrivateKeys = findPrivateKeyIdFromPrivateKeys({
      response: privateKeysResponse,
      walletAddress: input.walletAddress,
      walletAccountId: input.walletAccountId,
    });
    if (fromPrivateKeys) return fromPrivateKeys;

    if (DEBUG_TURNKEY) {
      console.error('[chainworker] Turnkey private key resolution miss', {
        organizationId: input.organizationId,
        walletAddress: input.walletAddress,
        walletAccountId: input.walletAccountId,
        walletAccountsTopLevelKeys: Object.keys(walletAccountsResponse),
        privateKeysTopLevelKeys: Object.keys(privateKeysResponse),
      });
    }

    throw new Error(
      `Could not resolve privateKeyId for wallet ${input.walletAddress} in organization ${input.organizationId}`
    );
  })();

  privateKeyIdByWalletKey.set(cacheKey, resolver);
  try {
    return await resolver;
  } catch (error) {
    privateKeyIdByWalletKey.delete(cacheKey);
    throw error;
  }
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
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  throw lastError ?? new Error('Turnkey sign_raw_payload failed');
}

class TurnkeySigner {
  constructor(
    private readonly organizationId: string,
    private readonly walletAccountId: string,
    private readonly walletAddress: string
  ) {}

  async getAddress(): Promise<string> {
    return this.walletAddress;
  }

  async _signTypedData(
    domain: TypedDataDomain,
    types: Record<string, Array<{ name: string; type: string }>>,
    value: Record<string, unknown>
  ): Promise<string> {
    const digest = utils._TypedDataEncoder.hash(domain, types, value);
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
    return signDigestWithTurnkey({
      organizationId: this.organizationId,
      signWithCandidates,
      digestHex: digest,
    });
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
    signTypedData: async (typedData) => {
      const digest = hashTypedData(typedData as Parameters<typeof hashTypedData>[0]);
      return signDigestWithTurnkey({
        organizationId: input.organizationId,
        signWithCandidates,
        digestHex: digest,
      }) as Promise<`0x${string}`>;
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
  if (!POLYMARKET_RELAYER_URL) {
    throw new Error('POLYMARKET_RELAYER_URL is required');
  }

  const walletClient = createWalletClient({
    account: createTurnkeyViemAccount(input),
    chain: getChain(),
    transport: getTransport(),
  });

  return new RelayClient(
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
}

async function fetchCtfMarket(
  conditionId: string,
  operation: 'buy' | 'settle'
): Promise<CtfMarket> {
  assertCtfCondition(conditionId);
  // Bound resolution polling independently of the authenticated order client.
  const response = await fetch(`${POLYMARKET_CLOB_URL.replace(/\/$/, '')}/markets/${conditionId}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`CLOB market lookup failed (HTTP ${response.status})`);
  return parseCtfMarket(conditionId, await response.json(), operation);
}

async function checkTradeFunding(safe: Address, amount: bigint, negRisk: boolean) {
  const spenders = negRisk
    ? [contracts.negRiskExchange, contracts.negRiskAdapter]
    : [contracts.exchange];
  const operators = [
    ...spenders,
    negRisk ? contracts.negRiskCollateralAdapter : contracts.collateralAdapter,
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
          address: contracts.ctf,
          abi: erc1155Abi,
          functionName: 'isApprovedForAll',
          args: [safe, operator],
        }) as const
    ),
  ];
  const [balance, ...approvals] = await createPolymarketPublicClient().multicall({
    allowFailure: false,
    contracts: reads,
  });
  if (typeof balance !== 'bigint' || balance < amount)
    throw new Error('Safe has insufficient pUSD for the requested order');
  if (approvals.some((value) => (typeof value === 'bigint' ? value < amount : !value))) {
    throw new Error('Safe requires CLOB V2 approvals before trading');
  }
}

async function readPositionBalance(input: {
  walletAddress: Address;
  tokenId: string;
}): Promise<bigint> {
  return createPolymarketPublicClient().readContract({
    address: contracts.ctf,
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

function decimalToBaseUnits(value: string, decimals = 6): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (/^\d+$/u.test(trimmed)) {
    return trimmed;
  }

  const match = /^(\d+)(?:\.(\d+))?$/u.exec(trimmed);
  if (!match) return null;
  const whole = match[1];
  const fractionRaw = match[2] ?? '';
  const fraction = fractionRaw.slice(0, decimals).padEnd(decimals, '0');

  try {
    const wholeUnits = BigInt(whole) * 10n ** BigInt(decimals);
    const fractionUnits = fraction.length > 0 ? BigInt(fraction) : 0n;
    return (wholeUnits + fractionUnits).toString();
  } catch {
    return null;
  }
}

function resolveMemberPayoutFromOrder(member: RoundMember): string {
  const candidates = [member.orderSizeMatched, member.orderTakingAmount, member.orderSize];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const payoutAmount = decimalToBaseUnits(candidate, 6);
    if (payoutAmount && BigInt(payoutAmount) >= 0n) {
      return payoutAmount;
    }
  }
  return '0';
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
  }) {
    if (builderCode && !/^0x[0-9a-fA-F]{64}$/.test(builderCode)) {
      throw new Error('POLYMARKET_BUILDER_CODE must be a bytes32 hex string');
    }
    return new ClobClient({
      host: POLYMARKET_CLOB_URL,
      chain: getChain().id,
      signer: params.signer,
      creds: params.creds,
      signatureType: SignatureTypeV2.POLY_GNOSIS_SAFE,
      funderAddress: normalizeAddressValue(params.funderAddress),
      builderConfig: builderCode ? { builderCode } : undefined,
      throwOnError: true,
      retryOnError: false,
    });
  }

  static buildTurnkeySigner(member: RoundMember): TurnkeySigner {
    const clubWallet = member.clubWallet;
    if (!clubWallet || clubWallet.isDisabled) {
      throw new Error(`Missing active club wallet for user ${member.userId}`);
    }
    if (!member.user.turnkeySubOrgId) {
      throw new Error(`Missing Turnkey sub-org for user ${member.userId}`);
    }

    return new TurnkeySigner(
      member.user.turnkeySubOrgId,
      clubWallet.turnkeyWalletAccountId,
      clubWallet.turnkeyWalletAddress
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
    return {
      isResolved: market.winner !== null,
      outcome: market.winner?.outcome ?? null,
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
      outcome: details.outcome,
      resolvedAt: details.resolvedAt,
    };
  }

  static isWinningRound(
    round: Pick<PendingRound, 'targetOutcome' | 'outcome'>,
    resolvedOutcome?: string | null
  ): boolean {
    const roundOutcome = normalizeLabel(resolvedOutcome ?? round.outcome);
    const targetOutcome = normalizeLabel(round.targetOutcome);
    return roundOutcome !== null && targetOutcome !== null && roundOutcome === targetOutcome;
  }

  static isWinningResolution(
    round: Pick<PendingRound, 'targetOutcome' | 'targetTokenId' | 'outcome'>,
    resolution: MarketResolutionDetails
  ): boolean {
    if (!resolution.isResolved || !resolution.winnerTokenId || !resolution.outcome) {
      throw new Error('Cannot settle without a confirmed CLOB winner');
    }
    assertCtfOutcome(resolution.tokens, round.targetTokenId, round.targetOutcome);
    if (round.outcome && normalizeLabel(round.outcome) !== normalizeLabel(resolution.outcome)) {
      throw new Error('Stored resolution differs from the latest CLOB winner');
    }
    return resolution.winnerTokenId === round.targetTokenId;
  }

  static async getWinningPositionBalance(params: {
    round: Pick<PendingRound, 'targetTokenId'>;
    member: RoundMember;
  }): Promise<bigint> {
    const safeAddress = normalizeAddressValue(this.getFunderAddress(params.member));
    return readPositionBalance({
      walletAddress: safeAddress,
      tokenId: params.round.targetTokenId,
    });
  }

  static async redeemWinningPosition(params: {
    round: PendingRound;
    member: RoundMember;
    resolution: MarketResolutionDetails;
  }): Promise<RedemptionResult | null> {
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
    const call = ctfRedemption(round.conditionId, resolution.negRisk);
    let positionBalance: bigint | null = null;
    if (member.redemptionAttempt == null) {
      positionBalance = await readPositionBalance({
        walletAddress: safeAddress,
        tokenId: round.targetTokenId,
      });
      if (positionBalance <= 0n) {
        return null;
      }

      const approved = await publicClient.readContract({
        address: contracts.ctf,
        abi: erc1155Abi,
        functionName: 'isApprovedForAll',
        args: [safeAddress, call.to],
      });
      if (!approved) throw new Error('Approve the pUSD redemption adapter in the club wallet');

      // Both CTF adapters sweep the Safe's entire balance for this condition.
      // Never assign a combined payout to just one of several open rounds.
      const { prisma } = await import('@prediction-club/db');
      const otherPosition = await prisma.predictionRoundMember.findFirst({
        where: {
          userId: member.userId,
          predictionRoundId: { not: round.id },
          predictionRound: {
            clubId: round.clubId,
            conditionId: { equals: round.conditionId, mode: 'insensitive' },
            status: { in: ['PENDING', 'COMMITTED', 'RESOLVED'] },
            settledAt: null,
          },
        },
        select: { id: true },
      });
      if (otherPosition)
        throw new Error('Multiple open rounds share a Safe and condition, review required');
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
      call,
      relay: relayClient,
      positionBalance,
      getReceipt: (hash) => publicClient.getTransactionReceipt({ hash }),
    });
  }

  static computeMemberPayouts(
    round: Pick<PendingRound, 'id' | 'targetOutcome' | 'outcome'>,
    members: RoundMember[],
    resolvedOutcome?: string | null
  ): MemberPayout[] | null {
    if (members.length === 0) return null;

    const isWinningRound = this.isWinningRound(round, resolvedOutcome);

    return members.map((member) => {
      const payoutAmount = isWinningRound ? resolveMemberPayoutFromOrder(member) : '0';
      return {
        userId: member.userId,
        payoutAmount,
        pnlAmount: (BigInt(payoutAmount) - BigInt(member.commitAmount)).toString(),
      };
    });
  }

  static async placeMarketOrder(params: {
    conditionId: string;
    targetOutcome: string;
    tokenId: string;
    commitAmount: string;
    member: RoundMember;
    beforeSubmit: () => Promise<void>;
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
    assertCtfOutcome(market.tokens, tokenId, params.targetOutcome);
    if (market.closed) throw new ClosedMarketError();
    if (!market.acceptingOrders || market.tokens.some((token) => token.winner)) {
      throw new Error('CLOB market is not accepting orders');
    }
    const funderAddress = normalizeAddressValue(this.getFunderAddress(member));
    await checkTradeFunding(funderAddress, BigInt(commitAmount), market.negRisk);
    const clobClient = this.buildClient({
      signer: this.buildTurnkeySigner(member),
      creds: this.getStoredPolymarketCreds(member),
      funderAddress,
    });
    return submitCtfBuy(clobClient, {
      tokenId,
      targetOutcome: params.targetOutcome,
      amount: Number(commitAmount) / 1_000_000,
      negRisk: market.negRisk,
      beforeSubmit: params.beforeSubmit,
    });
  }
}
