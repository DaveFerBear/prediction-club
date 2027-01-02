import {
  AssetType,
  createL2Headers,
  SignatureTypeV2,
  type ApiKeyCreds,
} from '@polymarket/clob-client-v2';
import { Prisma, prisma } from '@prediction-club/db';
import { agentOwnerEmail } from '@prediction-club/shared';
import { getAddress, isAddressEqual, parseAbi, zeroAddress, type Address } from 'viem';
import { assertWorkerCanBuy } from '../../../../chainworker/src/controllers/order-eligibility';
import {
  createPolymarketPublicClient,
  POLYMARKET_CHAIN_ID,
  POLYMARKET_CLOB_URL,
} from '../../lib/polymarket';
import {
  readTradingStatus,
  tradingOperators,
  tradingSpenders,
} from '../../lib/polymarket-collateral';

type Destination = { clubId: string; userId: string };
const ownership = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
]);

async function polygonClient() {
  if (
    process.env.AGENT_TAP_PRIVATE_KEY !== undefined ||
    POLYMARKET_CHAIN_ID !== 137 ||
    POLYMARKET_CLOB_URL !== 'https://clob.polymarket.com' ||
    !process.env.POLYGON_RPC_URL?.startsWith('https://') ||
    tradingSpenders.length !== 3 ||
    tradingOperators.length !== 5
  )
    throw new Error('Unexpected wallet environment');
  const client = createPolymarketPublicClient();
  if ((await client.getChainId()) !== 137) throw new Error('Unexpected chain');
  return client;
}

// Called only after the operator's original-club and source checks, with an exclusive
// creation claim. A lost response must never cause another Turnkey create request.
export async function provisionFanWallet(
  { clubId, userId }: Destination,
  endUserId: string
): Promise<void> {
  try {
    if (
      process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED !== 'true' ||
      (process.env.TURNKEY_API_BASE_URL || 'https://api.turnkey.com') !==
        'https://api.turnkey.com' ||
      process.env.POLYMARKET_RELAYER_URL !== 'https://relayer-v2.polymarket.com' ||
      !process.env.TURNKEY_ORGANIZATION_ID ||
      !process.env.TURNKEY_API_PUBLIC_KEY ||
      !process.env.TURNKEY_API_PRIVATE_KEY ||
      !process.env.POLY_BUILDER_API_KEY ||
      !process.env.POLY_BUILDER_SECRET ||
      !process.env.POLY_BUILDER_PASSPHRASE
    )
      throw new Error('Invalid provisioning configuration');
    await polygonClient();
    await assertWorkerCanBuy();
    const user = await prisma.user.findFirstOrThrow({
      where: {
        id: userId,
        turnkeySubOrgId: process.env.TURNKEY_ORGANIZATION_ID,
        email: { equals: agentOwnerEmail, mode: 'insensitive' },
        memberships: {
          some: { clubId, role: 'ADMIN', status: 'ACTIVE', club: { isPublic: true } },
        },
        clubWallets: { none: { clubId } },
      },
      select: {
        turnkeySubOrgId: true,
        turnkeyEndUserId: true,
        _count: { select: { clubWallets: true } },
      },
    });
    // Reserve the default wallet. Turnkey also counts any wallets outside the app.
    if (
      !user.turnkeySubOrgId ||
      !user.turnkeyEndUserId ||
      user.turnkeyEndUserId !== endUserId ||
      user._count.clubWallets >= 99
    )
      throw new Error('Agent wallet unavailable');
    const { ClubWalletController } = await import('../../controllers/ClubWalletController');
    await ClubWalletController.ensureClubWallet({
      clubId,
      userId,
      newAgent: { subOrgId: user.turnkeySubOrgId, endUserId: user.turnkeyEndUserId },
    });
  } catch {
    // SDK errors may include credentials or signed transaction payloads.
    throw new Error('Fan wallet provisioning failed');
  }
}

async function verifyExchangeAccess(owner: Address, credentials: ApiKeyCreds) {
  // L2 authentication uses the API credential and owner address only. Never ask
  // Turnkey for another signature or allow signed headers to follow a redirect.
  const requestPath = '/balance-allowance';
  const headers = await createL2Headers(
    {
      getAddress: async () => owner,
      _signTypedData: async () => {
        throw new Error('Signing disabled');
      },
    },
    credentials,
    { method: 'GET', requestPath }
  );
  const url = new URL(requestPath, POLYMARKET_CLOB_URL);
  url.searchParams.set('asset_type', AssetType.COLLATERAL);
  url.searchParams.set('signature_type', String(SignatureTypeV2.POLY_GNOSIS_SAFE));
  const response = await fetch(url, {
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)])),
    signal: AbortSignal.timeout(10_000),
    cache: 'no-store',
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Exchange access unavailable');
  const result = await response.json();
  if (result?.error || typeof result?.balance !== 'string' || !/^\d+$/.test(result.balance))
    throw new Error('Unexpected balance response');
}

// A separate, repeatable verification step. Only public IDs leave the worker.
export async function verifyFanWallet({
  clubId,
  userId,
}: Destination): Promise<{ safe: Address; owner: Address; walletId: string }> {
  try {
    const client = await polygonClient();
    const wallet = await prisma.clubWallet.findFirstOrThrow({
      where: {
        userId,
        clubId,
        isDisabled: false,
        provisioningStatus: 'READY',
        provisionedAt: { not: null },
        pendingFunding: { equals: Prisma.DbNull },
        user: {
          email: { equals: agentOwnerEmail, mode: 'insensitive' },
          turnkeySubOrgId: { not: null },
        },
        club: { isPublic: true, members: { some: { userId, role: 'ADMIN', status: 'ACTIVE' } } },
      },
      select: {
        id: true,
        turnkeyWalletAddress: true,
        turnkeyWalletAccountId: true,
        turnkeyDelegatedUserId: true,
        turnkeyPolicyId: true,
        user: { select: { turnkeyEndUserId: true } },
        polymarketSafeAddress: true,
        polymarketApiKeyId: true,
        polymarketApiSecret: true,
        polymarketApiPassphrase: true,
      },
    });
    const {
      polymarketApiKeyId: key,
      polymarketApiSecret: secret,
      polymarketApiPassphrase: passphrase,
    } = wallet;
    if (
      !wallet.user.turnkeyEndUserId ||
      wallet.turnkeyDelegatedUserId !== wallet.user.turnkeyEndUserId ||
      !wallet.turnkeyWalletAccountId ||
      wallet.turnkeyPolicyId !== 'strict-default-v1' ||
      !wallet.polymarketSafeAddress ||
      !key?.trim() ||
      !secret?.trim() ||
      !passphrase?.trim()
    )
      throw new Error('Incomplete wallet');
    const { checkSafe } = await import('../../lib/withdrawal-relay');
    const owner = getAddress(wallet.turnkeyWalletAddress),
      safe = getAddress(wallet.polymarketSafeAddress);
    if (owner === zeroAddress || !checkSafe(owner, safe)) throw new Error('Unexpected Safe');
    const { number: blockNumber } = await client.getBlock({ blockTag: 'finalized' });
    if (typeof blockNumber !== 'bigint') throw new Error('No finalized block');
    const contract = { address: safe, abi: ownership, blockNumber } as const;
    const [owners, threshold, status] = await Promise.all([
      client.readContract({ ...contract, functionName: 'getOwners' }),
      client.readContract({ ...contract, functionName: 'getThreshold' }),
      readTradingStatus(safe, client, blockNumber),
    ]);
    if (
      owners.length !== 1 ||
      !isAddressEqual(owners[0], owner) ||
      threshold !== 1n ||
      !status.ready
    )
      throw new Error('Unverified Safe');
    await verifyExchangeAccess(owner, { key, secret, passphrase });
    return { walletId: wallet.id, safe, owner };
  } catch {
    throw new Error('Fan wallet verification failed');
  }
}
