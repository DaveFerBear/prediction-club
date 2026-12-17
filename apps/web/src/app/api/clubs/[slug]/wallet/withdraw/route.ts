import type { NextRequest } from 'next/server';
import {
  prisma,
  type Prisma,
  hasRecentRedemption,
  SAFE_SUBMISSION_WINDOW_MS,
} from '@prediction-club/db';
import {
  getAddress,
  isAddressEqual,
  isAddress,
  zeroAddress,
  recoverMessageAddress,
  type Address,
  type Hex,
} from 'viem';
import { z } from 'zod';
import {
  apiError,
  apiResponse,
  forbiddenError,
  unauthorizedError,
  validationError,
} from '@/lib/api';
import { AuthError, requireAuth } from '@/lib/auth';
import { getAppSessionFromRequest } from '@/lib/app-session';
import { signInteractiveWithdrawal } from '@/lib/turnkey-server';
import { checkSafe, prepareRelay, readSafeFunds } from '@/lib/withdrawal-relay';
import { withdrawalPayload, type WithdrawalAsset } from '@/lib/withdrawal';

const address = z.custom<Address>(
  (a) => typeof a === 'string' && isAddress(a) && a.toLowerCase() !== zeroAddress
);
const stamp = z.string().regex(/^30[0-9a-f]{132,144}$/);
const submission = z
  .object({
    walletId: z.string().min(1).max(128),
    asset: z.enum(['pUSD', 'USDC.e']),
    amount: z.string().regex(/^[1-9][0-9]{0,71}$/),
    destination: address,
    nonce: z.string().regex(/^(0|[1-9][0-9]{0,36})$/),
    timestampMs: z.string().regex(/^\d{13}$/),
    retry: z.literal(true).optional(),
    proof: z
      .object({
        oidcToken: z.string().min(1).max(8192),
        publicKey: z.string().regex(/^0[23][a-f0-9]{64}$/),
        identitySignature: stamp,
        signingSignature: stamp,
        destinationSignature: z.custom<Hex>(
          (s) => typeof s === 'string' && /^0x[0-9a-f]{130}$/i.test(s)
        ),
      })
      .strict(),
  })
  .strict();

class Denied extends Error {}
class Conflict extends Error {}

async function walletFor(request: NextRequest, slug: string) {
  const user = await requireAuth(request);
  const session = getAppSessionFromRequest(request);
  if (
    !user.turnkeySubOrgId ||
    !user.turnkeyEndUserId ||
    session?.turnkeyEndUserId !== user.turnkeyEndUserId
  )
    throw new Denied();
  const wallet = await prisma.clubWallet.findFirst({
    where: {
      userId: user.id,
      isDisabled: false,
      provisioningStatus: 'READY',
      club: { slug, members: { some: { userId: user.id, status: 'ACTIVE' } } },
    },
    select: { id: true, clubId: true, polymarketSafeAddress: true, turnkeyWalletAddress: true },
  });
  if (
    !wallet?.polymarketSafeAddress ||
    !isAddress(wallet.polymarketSafeAddress) ||
    !isAddress(wallet.turnkeyWalletAddress)
  )
    throw new Denied();
  const safe = getAddress(wallet.polymarketSafeAddress);
  const owner = getAddress(wallet.turnkeyWalletAddress);
  if (!checkSafe(owner, safe)) throw new Denied();
  return {
    walletId: wallet.id,
    clubId: wallet.clubId,
    userId: user.id,
    primary: user.primaryWithdrawalAddress,
    organizationId: user.turnkeySubOrgId,
    endUserId: user.turnkeyEndUserId,
    safe,
    owner,
  };
}

type Context = Awaited<ReturnType<typeof walletFor>>;
async function fundsFor(ctx: Context, tx: Prisma.TransactionClient = prisma) {
  const pending = await tx.ledgerEntry.findMany({
    where: {
      type: 'COMMIT',
      asset: 'pUSD',
      clubId: ctx.clubId,
      userId: ctx.userId,
      predictionRound: { status: 'PENDING', settledAt: null },
    },
    select: { amount: true },
  });
  const reserved = pending.reduce((sum, row) => {
    if (BigInt(row.amount) >= 0n) throw new Conflict('Invalid pending commitment.');
    return sum - BigInt(row.amount);
  }, 0n);
  const { balances, nonce, fromBlock } = await readSafeFunds(ctx.safe);
  const available: Record<WithdrawalAsset, string> = {
    pUSD: (balances.pUSD > reserved ? balances.pUSD - reserved : 0n).toString(),
    'USDC.e': balances['USDC.e'].toString(),
  };
  return { available, nonce, fromBlock };
}

const summary = {
  id: true,
  asset: true,
  amount: true,
  destination: true,
  status: true,
  txHash: true,
  submittedAt: true,
  nonce: true,
} as const;
function failure(error: unknown) {
  if (error instanceof AuthError) return unauthorizedError();
  if (error instanceof Denied)
    return forbiddenError('Sign in as the active owner of this club wallet and confirm again.');
  if (error instanceof Conflict) return apiError('WITHDRAWAL_CONFLICT', error.message, 409);
  return apiError(
    'WITHDRAWAL_UNAVAILABLE',
    'Could not verify the wallet. Refresh to check the withdrawal status.',
    503
  );
}

export async function GET(request: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const ctx = await walletFor(request, params.slug);
    const latest = await prisma.withdrawal.findFirst({
      where: { clubWalletId: ctx.walletId },
      orderBy: { createdAt: 'desc' },
      select: summary,
    });
    const [{ nonce, available }, redemptionInProgress] = await Promise.all([
      fundsFor(ctx),
      hasRecentRedemption(prisma, ctx.clubId, ctx.userId),
    ]);
    const { walletId, safe, owner, organizationId, primary } = ctx;
    return apiResponse({
      walletId,
      safe,
      owner,
      organizationId,
      primary,
      nonce,
      available: latest?.status === 'PENDING' ? { pUSD: '0', 'USDC.e': '0' } : available,
      latest,
      redemptionInProgress,
      retryAvailable:
        latest?.status === 'PENDING' &&
        latest.nonce === nonce &&
        latest.submittedAt.getTime() + SAFE_SUBMISSION_WINDOW_MS <= Date.now(),
    });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const ctx = await walletFor(request, params.slug);
    if (
      request.headers.get('content-type')?.split(';')[0] !== 'application/json' ||
      (request.headers.has('sec-fetch-site') &&
        request.headers.get('sec-fetch-site') !== 'same-origin')
    )
      return validationError('Expected a same-origin JSON confirmation.');
    const input = submission.safeParse(await request.json().catch(() => null));
    if (!input.success) return validationError('Review the withdrawal and confirm both wallets.');
    const { proof, retry, ...fields } = input.data;
    const { organizationId, endUserId, walletId, safe, owner, clubId, userId } = ctx;
    const plan = {
      ...fields,
      destination: getAddress(fields.destination),
      organizationId,
      safe,
      owner,
    };
    if (
      plan.walletId !== walletId ||
      [safe, owner].some((a) => isAddressEqual(a, plan.destination)) ||
      (ctx.primary && ctx.primary.toLowerCase() !== plan.destination.toLowerCase())
    )
      throw new Denied();
    const { id, message } = withdrawalPayload(plan);
    const prior = await prisma.withdrawal.findUnique({
      where: { id, clubWalletId: walletId },
      select: summary,
    });
    if (prior && (!retry || prior.status !== 'PENDING')) return apiResponse(prior);
    if (
      retry &&
      (!prior ||
        prior.submittedAt.getTime() + SAFE_SUBMISSION_WINDOW_MS >
          Math.min(Date.now(), Number(plan.timestampMs)))
    )
      throw new Conflict('Wait five minutes before confirming this transfer again.');
    if (Math.abs(Date.now() - Number(plan.timestampMs)) > 300_000)
      throw new Conflict('Confirmation expired. Start again.');
    const recipient = await recoverMessageAddress({
      message,
      signature: proof.destinationSignature,
    }).catch(() => null);
    if (!recipient || !isAddressEqual(recipient, plan.destination)) throw new Denied();
    const signature = await signInteractiveWithdrawal(plan, proof, endUserId).catch(() => null);
    if (!signature) throw new Denied();
    const submit = await prepareRelay(plan, signature);

    // Match the order writer's lock. No network side effects inside this transaction.
    const reservation = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Club" WHERE id = ${clubId} FOR UPDATE`;
        const existing = await tx.withdrawal.findUnique({
          where: { id, clubWalletId: walletId },
          select: summary,
        });
        if (
          existing &&
          (!retry ||
            existing.status !== 'PENDING' ||
            prior?.submittedAt.getTime() !== existing.submittedAt.getTime())
        )
          return { row: existing, created: false };
        if (
          await tx.withdrawal.findFirst({
            where: { clubWalletId: walletId, status: 'PENDING', id: { not: id } },
            select: { id: true },
          })
        )
          throw new Conflict('Wait for the existing withdrawal to finish.');
        if (await hasRecentRedemption(tx, clubId, userId))
          throw new Conflict('A redemption is in progress. Refresh before withdrawing.');
        const eligible = await tx.clubWallet.findFirst({
          where: {
            id: walletId,
            userId,
            clubId,
            isDisabled: false,
            provisioningStatus: 'READY',
            polymarketSafeAddress: { equals: safe, mode: 'insensitive' },
            turnkeyWalletAddress: { equals: owner, mode: 'insensitive' },
            club: { members: { some: { userId, status: 'ACTIVE' } } },
          },
          select: { id: true },
        });
        if (!eligible) throw new Denied();
        const { available, nonce, fromBlock } = await fundsFor(ctx, tx);
        if (nonce !== plan.nonce)
          throw new Conflict('The Safe changed. Review the withdrawal again.');
        if (BigInt(plan.amount) > BigInt(available[plan.asset]))
          throw new Conflict('Insufficient funds after pending commitments.');
        // The first verified recipient becomes the user's single primary address across clubs.
        const { count } = await tx.user.updateMany({
          where: {
            id: userId,
            turnkeySubOrgId: organizationId,
            turnkeyEndUserId: endUserId,
            OR: [
              { primaryWithdrawalAddress: null },
              { primaryWithdrawalAddress: { equals: plan.destination, mode: 'insensitive' } },
            ],
          },
          data: { primaryWithdrawalAddress: plan.destination },
        });
        if (count !== 1) throw new Denied();
        if (existing) {
          // An explicit fresh signature may re-broadcast only the exact same
          // Safe transaction. A consumed nonce can never execute it again.
          const row = await tx.withdrawal.update({
            where: { id, status: 'PENDING', submittedAt: existing.submittedAt },
            data: { submittedAt: new Date() },
            select: summary,
          });
          return { row, created: true };
        }
        const row = await tx.withdrawal.create({
          data: {
            id,
            clubWalletId: walletId,
            safeAddress: safe,
            nonce,
            fromBlock,
            destination: plan.destination,
            asset: plan.asset,
            amount: plan.amount,
          },
          select: summary,
        });
        return { row, created: true };
      },
      { timeout: 15000 }
    );
    if (reservation.created) {
      // Persist before broadcast. The observer reconciles by Safe hash even when
      // this request dies after the POST or the relayer loses its response.
      try {
        const relayId = await submit();
        if (relayId) await prisma.withdrawal.update({ where: { id }, data: { relayId } });
      } catch {
        return apiResponse(reservation.row, 202);
      }
    }
    return apiResponse(reservation.row, 202);
  } catch (error) {
    return failure(error);
  }
}
