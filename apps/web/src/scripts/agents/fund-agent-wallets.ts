import { formatUnits, isHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Prisma, prisma } from '@prediction-club/db';
import { createPolymarketPublicClient, POLYMARKET_CHAIN_ID } from '@/lib/polymarket';
import { installAgentLogging } from './shared';
import { loadAgentsConfig } from './agent-config';
import { fundAgentWallet, type FundingIntent, type FundingExecution } from './agent-funding';
import { approvedClubIds, FundingPolicyError } from './funding-policy';
import { reconcileFunding } from './funding-transfer';
import { fundingCommand } from './funding-command';

type Command = ReturnType<typeof fundingCommand>;
const log = (line: string) => console.log('[agent:fund] ' + line);

// Only the isolated treasury command reads this key. Require explicit
// environment injection, including for manual runs. Do not load web env files.
function execution(mode: 'preview' | 'execute'): FundingExecution {
  if (mode === 'preview') return { mode };
  const key = process.env.AGENT_TAP_PRIVATE_KEY?.trim() ?? '';
  const hex = key.startsWith('0x') ? key : '0x' + key;
  if (!isHex(hex) || hex.length !== 66) throw new Error('Missing tap credentials');
  return { mode, account: privateKeyToAccount(hex) };
}

async function candidates(
  command: Exclude<Command, { scope: 'reconcile' }>
): Promise<FundingIntent[]> {
  const approved = approvedClubIds(command.scope);
  if (command.scope === 'auto') {
    if (!approved.length) return [];
    const requests = await prisma.predictionFundingRequest.findMany({
      where: { clubId: { in: approved }, processedAt: null, expiresAt: { gt: new Date() } },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      select: { clubId: true, id: true },
    });
    return requests.map(({ clubId, id }) => ({ scope: 'auto', clubId, predictionId: id }));
  }
  const selected = loadAgentsConfig().agents.filter(
    (agent) =>
      agent.enabled &&
      (!command.agent || agent.id === command.agent) &&
      (!command.clubSlug || agent.clubSlug === command.clubSlug)
  );
  if (!selected.length || (command.mode === 'execute' && selected.length !== 1))
    throw new Error('Manual scope must match an existing agent');
  const clubs = await prisma.club.findMany({
    where: { id: { in: approved }, slug: { in: selected.map((agent) => agent.clubSlug) } },
    select: { id: true, slug: true },
  });
  if ((command.agent || command.clubSlug) && clubs.length !== 1)
    throw new FundingPolicyError('FUNDING_NOT_APPROVED');
  return clubs.map(({ id, slug }) => ({ scope: 'manual', clubId: id, clubSlug: slug }));
}

async function main() {
  const command = fundingCommand(process.argv.slice(2));
  if (
    POLYMARKET_CHAIN_ID !== 137 ||
    !process.env.DATABASE_URL ||
    !process.env.POLYGON_RPC_URL?.startsWith('https://')
  )
    throw new Error('Missing treasury environment');
  const client = createPolymarketPublicClient();
  if (command.scope === 'reconcile' || (command.scope === 'auto' && command.mode === 'execute')) {
    const settled = await reconcileFunding(client);
    if (settled) log(`RECONCILED club=${settled.clubId} tx=${settled.txHash}`);
    if (command.scope === 'reconcile') {
      if (!settled) log('No outstanding transfer');
      return;
    }
  }
  const intents = await candidates(command);
  log(`scope=${command.scope} mode=${command.mode} candidates=${intents.length}`);
  if (!intents.length) return;
  const action = execution(command.mode);
  for (const intent of intents) {
    const label =
      'club=' +
      intent.clubId +
      (intent.scope === 'auto' ? ' prediction=' + intent.predictionId : '');
    try {
      const result = await fundAgentWallet(client, intent, action);
      const amount = result.amount === undefined ? '' : ' pUSD=' + formatUnits(result.amount, 6);
      const destination = result.safeAddress ? ' safe=' + result.safeAddress : '';
      const tx = result.status === 'FUNDED' ? ' tx=' + result.txHash : '';
      log(result.status + ' ' + label + amount + destination + tx);
    } catch (error) {
      // RPC failures may contain the full signed transaction. Only emit
      // locally defined safe failure codes and public identifiers.
      const reason = error instanceof FundingPolicyError ? error.code : 'CHECK_FAILED';
      log(reason + ' ' + label);
      process.exitCode = 1;
      if (
        command.mode === 'execute' &&
        (await prisma.clubWallet.findFirst({
          where: { pendingFunding: { not: Prisma.DbNull } },
          select: { id: true },
        }))
      )
        break;
    }
  }
}

installAgentLogging();
void main()
  .catch((error) => {
    log(
      error instanceof FundingPolicyError
        ? error.code
        : 'Stopped. Check flags, funding policy, environment and pending receipts.'
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
