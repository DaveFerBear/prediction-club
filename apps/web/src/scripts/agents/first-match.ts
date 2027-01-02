import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { prisma } from '@prediction-club/db';
import { agentOwnerEmail } from '@prediction-club/shared';
import { z } from 'zod';
import { isAddressEqual, getAddress } from 'viem';
import { assertWorkerCanBuy } from '../../../../chainworker/src/controllers/order-eligibility';
import {
  predictorPolicy,
  readFirstMatchPolicy,
  parseFirstMatchPolicy,
  validateClubs,
} from '../../../../chainworker/src/controllers/predictor-policy';
import { eligibleReceipt, originalClubs } from './first-match-plan';

const input = z
  .object({
    mode: z.enum(['scan', 'create', 'verify']),
    target: z
      .object({
        clubId: z.string(),
        requestId: z.string(),
        claimedAt: z.string().datetime(),
        walletId: z.string().optional(),
      })
      .strict()
      .optional(),
    secrets: z
      .object({
        TURNKEY_API_PUBLIC_KEY: z.string().min(1),
        TURNKEY_API_PRIVATE_KEY: z.string().min(1),
        TURNKEY_API_BASE_URL: z.string().url(),
        POLYMARKET_RELAYER_URL: z.string().url(),
        POLY_BUILDER_API_KEY: z.string().min(1),
        POLY_BUILDER_SECRET: z.string().min(1),
        POLY_BUILDER_PASSPHRASE: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('First-match guard');
}
function read(path: string) {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}
async function main() {
  let payload = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    payload += chunk;
    check(payload.length < 16384);
  }
  const { mode, target, secrets } = input.parse(JSON.parse(payload));
  check((mode === 'scan') === !target && (mode === 'create') === !!secrets);
  check(
    !process.env.AGENT_TAP_PRIVATE_KEY &&
      process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED === 'true'
  );
  const extra = readFirstMatchPolicy();
  check(extra);
  const policy = predictorPolicy();
  const { agentUserId: userId, enabledAt } = extra;
  const { clubs, sender } = originalClubs(read('/manifest.json'), read('/policy/origins.json'));
  const [agent, ...others] = await prisma.user.findMany({
    where: { email: { equals: agentOwnerEmail, mode: 'insensitive' } },
    select: { id: true, turnkeySubOrgId: true, turnkeyEndUserId: true },
    take: 2,
  });
  check(!others.length && agent?.id === userId && agent.turnkeySubOrgId && agent.turnkeyEndUserId);
  const identity = createHash('sha256')
    .update([userId, agent.turnkeySubOrgId, agent.turnkeyEndUserId].join('|'))
    .digest('hex');
  check(identity === process.env.FIRST_MATCH_AGENT_HASH);
  // Load API clients only after selecting the agent's own sub-organization.
  // No parent org operations, no wallet key export, no treasury signer.
  if (secrets)
    Object.assign(process.env, secrets, { TURNKEY_ORGANIZATION_ID: agent.turnkeySubOrgId });
  const { fundingDestinations } = await import('./funding-policy');
  const funding = fundingDestinations();
  check(
    policy.clubs.length === 22 + extra.clubs.length &&
      funding.approvals.length === policy.clubs.length &&
      isAddressEqual(funding.sender, getAddress(sender))
  );
  const allowed = new Set(policy.clubs.map((p) => p.clubId));
  for (const pin of policy.clubs) {
    const f = funding.approvals.find((a) => a.clubId === pin.clubId);
    check(
      f?.scope === 'auto' &&
        f.agentUserId === userId &&
        f.creatorId === pin.creatorId &&
        isAddressEqual(f.safe, pin.safe)
    );
  }
  const open = await prisma.predictionFundingRequest.findMany({
    where: {
      processedAt: null,
      createdAt: { gte: new Date(enabledAt) },
      ...(mode === 'verify' ? {} : { expiresAt: { gt: new Date() } }),
      clubId: { notIn: [...allowed] },
      ...(target ? { id: target.requestId } : {}),
    },
    select: {
      id: true,
      clubId: true,
      payload: true,
      createdAt: true,
      expiresAt: true,
      processedAt: true,
      club: {
        select: {
          id: true,
          slug: true,
          createdAt: true,
          isPublic: true,
          createdByUserId: true,
          members: { where: { userId, status: 'ACTIVE', role: 'ADMIN' }, select: { userId: true } },
          xAccounts: { select: { authorId: true, handle: true, status: true } },
          clubWallets: {
            where: { userId },
            select: { id: true, isDisabled: true, createdAt: true, provisioningStatus: true },
          },
        },
      },
    },
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
  });
  const candidates = new Map<string, { clubId: string; slug: string; requestId: string }>();
  for (const row of open) {
    const original = clubs.get(row.clubId);
    // Finality can arrive after expiry. Validate against the pre-creation claim
    // only when checking an already journaled setup. Funding still checks live expiry.
    const at = mode === 'verify' && target ? Date.parse(target.claimedAt) : Date.now();
    if (
      !original ||
      !at ||
      !eligibleReceipt(row, row.club, original, userId, enabledAt, at) ||
      candidates.has(row.clubId)
    )
      continue;
    const wallets = row.club.clubWallets;
    if (mode === 'scan') {
      if (!wallets.length)
        candidates.set(row.clubId, { clubId: row.clubId, slug: original.slug, requestId: row.id });
      continue;
    }
    check(target && target.clubId === row.clubId && target.requestId === row.id);
    const args = { userId, clubId: row.clubId };
    const { provisionFanWallet, verifyFanWallet } = await import('./first-match-wallet');
    if (mode === 'create') {
      check(
        !wallets.length &&
          !target.walletId &&
          Math.abs(Date.now() - Date.parse(target.claimedAt)) < 60_000
      );
      await provisionFanWallet(args, agent.turnkeyEndUserId);
      const wallet = await prisma.clubWallet.findUniqueOrThrow({
        where: { userId_clubId: args },
        select: { id: true, provisioningStatus: true, isDisabled: true },
      });
      check(wallet.provisioningStatus === 'READY' && !wallet.isDisabled);
      return { walletId: wallet.id };
    }
    check(
      at <= Date.now() &&
        wallets.length === 1 &&
        wallets[0].id === target.walletId &&
        wallets[0].createdAt >= row.createdAt &&
        !wallets[0].isDisabled
    );
    await assertWorkerCanBuy();
    const wallet = await verifyFanWallet(args);
    check(wallet.walletId === target.walletId && !isAddressEqual(wallet.safe, getAddress(sender)));
    const [author, ...extraAuthors] = original.authors;
    const pin = {
      ...wallet,
      ...author,
      clubId: row.clubId,
      creatorId: original.creatorId,
      agentUserId: userId,
      slug: original.slug,
      ...(extraAuthors.length ? { extraAuthors } : {}),
    };
    parseFirstMatchPolicy({ ...extra, clubs: [...extra.clubs, pin] });
    validateClubs([...policy.clubs, pin], userId);
    return { pin };
  }
  check(mode === 'scan');
  const count = await prisma.clubWallet.count({ where: { userId } });
  return {
    candidates: [...candidates.values()],
    remaining: Math.max(0, 99 - count),
    active: allowed.size,
  };
}

// Only the validated result is returned to the host. No provider output or credentials.
console.log = console.warn = console.error = console.info = console.debug = () => {};
main()
  .then((result) => process.stdout.write(JSON.stringify(result) + '\n'))
  .catch(() => {
    process.stderr.write('[first-match] Guard or provider check failed\n');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
