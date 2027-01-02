import { prisma } from '@prediction-club/db';
import { predictionSchema } from '@prediction-club/shared/predictions';
import { isAddressEqual } from 'viem';
import { createPolymarketPublicClient, POLYMARKET_CHAIN_ID } from '@/lib/polymarket';
import { predictorPolicy } from '../../../../chainworker/src/controllers/predictor-policy';
import { installAgentLogging } from './shared';
import { fundingDestinations } from './funding-policy';
import { reservePrediction } from './predictor-trading';

const log = (line: string) => process.stdout.write('[predictor:trade] ' + line + '\n');

// Deliberately separate from the treasury command. Never load credentials or sign here.
async function main() {
  const args = process.argv.slice(2);
  if (
    args.length > 1 ||
    (args.length && !['--execute', '--dry-run'].includes(args[0])) ||
    process.env.AGENT_TAP_PRIVATE_KEY !== undefined ||
    POLYMARKET_CHAIN_ID !== 137 ||
    !process.env.DATABASE_URL ||
    !process.env.POLYGON_RPC_URL?.startsWith('https://')
  )
    throw new Error('Invalid command or environment');
  const mode = args[0] === '--execute' ? 'execute' : 'preview';
  const policy = predictorPolicy();
  const approvals = new Map(
    fundingDestinations()
      .approvals.filter((a) => a.scope === 'auto')
      .map((a) => [a.clubId, a])
  );
  const ids = policy.clubs.map((pin) => {
    const approval = approvals.get(pin.clubId);
    if (
      !approval ||
      pin.agentUserId !== approval.agentUserId ||
      pin.creatorId !== approval.creatorId ||
      !isAddressEqual(pin.safe, approval.safe)
    )
      throw new Error('Inconsistent approval');
    return pin.clubId;
  });
  const client = createPolymarketPublicClient();
  if ((await client.getChainId()) !== 137) throw new Error('Wrong chain');
  const cutoff = new Date(policy.enabledAt);
  const requests = await prisma.predictionFundingRequest.findMany({
    where: {
      clubId: { in: ids },
      createdAt: { gte: cutoff },
      processedAt: { not: null },
      expiresAt: { gt: new Date(Date.now() + 120_000) },
    },
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    select: { id: true, payload: true, clubId: true },
  });
  const counts = { PREVIEW: 0, RESERVED: 0, SKIPPED: 0, FAILED: 0 };
  for (const request of requests) {
    try {
      const { source } = predictionSchema.parse(request.payload);
      const approvedAt = approvals.get(request.clubId)?.approvedAt;
      if (
        !approvedAt ||
        Date.parse(source.postedAt) < Math.max(cutoff.getTime(), Date.parse(approvedAt))
      ) {
        counts.SKIPPED++;
        continue;
      }
      const { status } = await reservePrediction(client, request.id, mode);
      counts[status]++;
      if (status !== 'SKIPPED') log(status + ' club=' + request.clubId);
    } catch {
      // Avoid logging RPC responses, database errors or source content.
      log('CHECK_FAILED club=' + request.clubId);
      counts.FAILED++;
      process.exitCode = 1;
    }
  }
  log(
    `mode=${mode} clubs=${ids.length} since=${policy.enabledAt} candidates=${requests.length} ${JSON.stringify(counts)}`
  );
}

installAgentLogging();
void main()
  .catch(() => {
    log('Stopped. Check flags, policy, environment and RPC.');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
