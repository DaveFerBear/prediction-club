import { config } from 'dotenv';
import { resolve } from 'node:path';
import { formatUnits } from 'viem';
import { assertWorkerCanBuy } from '../../../../chainworker/src/controllers/order-eligibility';
import type { MarketProtocol } from '../../controllers/GammaController';
import { activeRoundWhere } from '../../lib/round-status';
import { scheduledBudget, scheduledWalletFilter, utcDayStart } from '../../lib/agent-orders';
import { getAgentById } from './agent-config';
import { executableCandidates } from './agent-market-window';
import { scheduledWallets } from './agent-schedule';
import {
  candidateSearch,
  chooseMarketAndOutcomeWithLlm,
  hashString,
  loadAiSdkRuntime,
  type AgentExecutionConfig,
} from './run-agent';
import {
  AGENT_OWNER_EMAIL,
  daysAgo,
  installAgentLogging,
  loadEnvForScripts,
  resolveOwnerUser,
} from './shared';

type Mode = '--check' | '--status' | '--commit';
type Wallet = ReturnType<typeof scheduledWallets>[number];
const log = (text: string) => console.log('[agent:schedule] ' + text);

// Never log raw SDK errors. They can include headers, prompts or provider URLs.
function failureCode(error: unknown) {
  if (!(error instanceof Error)) return 'CHECK_FAILED';
  if (
    error.name === 'LedgerError' &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z_]{1,64}$/.test(error.code)
  )
    return error.code;
  if (
    error.name === 'AI_APICallError' &&
    'statusCode' in error &&
    typeof error.statusCode === 'number'
  )
    return 'MODEL_HTTP_' + error.statusCode;
  return error.name.startsWith('AI_') ? 'MODEL_FAILED' : 'CHECK_FAILED';
}

async function runClub({ slug, address }: Wallet, mode: Mode, userId: string) {
  const { prisma } = await import('@prediction-club/db');
  const wallet = await prisma.clubWallet.findFirst({
    where: scheduledWalletFilter(userId, slug, address),
    select: { id: true, clubId: true },
  });
  if (!wallet) throw new Error('Wallet configuration');
  const { clubId } = wallet;
  const last = await prisma.predictionRound.findFirst({
    where: {
      clubId,
      createdByUserId: userId,
      OR: [{ createdAt: { gte: utcDayStart(new Date()) } }, { status: 'PENDING' }],
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      marketSlug: true,
      status: true,
      createdAt: true,
      members: {
        where: { userId },
        select: { orderId: true, orderStatus: true, commitAmount: true },
      },
    },
  });
  if (last) {
    const member = last.members[0];
    log(
      `${slug} ${last.status} round=${last.id} created=${last.createdAt.toISOString()} market=${last.marketSlug} order=${member?.orderStatus || '-'} orderId=${member?.orderId || '-'} amountMicros=${member?.commitAmount || '0'}`
    );
    return;
  }
  if (mode === '--status') {
    log(slug + ' no round today');
    return;
  }
  const { readTradingStatus, readV2TradingStatus } =
    await import('../../lib/polymarket-collateral');
  const { buyReservations } = await import('../../lib/buy-reservations');
  const [pending, withdrawals] = await Promise.all([
    buyReservations(prisma, clubId, [userId]),
    prisma.withdrawal.findMany({
      where: { clubWalletId: wallet.id, asset: 'pUSD', status: 'PENDING' },
      select: { amount: true },
    }),
  ]);
  const [v1, v2] = await Promise.all([
    readTradingStatus(address),
    process.env.AGENT_PROTOCOL_V2 === 'true' ? readV2TradingStatus(address) : null,
  ]);
  const protocols: MarketProtocol[] = [];
  if (v1.ready) protocols.push('v1');
  if (v2?.ready) protocols.push('v2');
  if (!protocols.length) {
    log(slug + ' SKIP trading approvals required');
    return;
  }
  const balance = v2 && v2.balance < v1.balance ? v2.balance : v1.balance;
  const available =
    pending.reduce((sum, e) => sum + BigInt(e.amount), balance) -
    withdrawals.reduce((sum, e) => sum + BigInt(e.amount), 0n);
  if (available < BigInt(scheduledBudget)) {
    log(slug + ' SKIP insufficient available pUSD');
    return;
  }
  const agent = getAgentById(slug);
  if (!agent || !agent.strategy.maxHoursToResolution) throw new Error('Strategy configuration');
  const strategy: AgentExecutionConfig = {
    ...agent.strategy,
    provider: agent.provider,
    model: agent.model,
    persona: agent.persona,
    maxHoursToResolution: agent.strategy.maxHoursToResolution,
  };
  const [excluded, roundCount] = await Promise.all([
    prisma.predictionRound.findMany({
      where: { clubId, OR: [activeRoundWhere, { createdAt: { gte: daysAgo(7) } }] },
      select: { conditionId: true },
    }),
    prisma.predictionRound.count({ where: { clubId } }),
  ]);
  const used = new Set(excluded.map((r) => r.conditionId.toLowerCase()));
  const offset = (hashString(slug) + roundCount) % strategy.queryPool.length;
  const { scheduledBuyPrices } = await import('../../lib/order-fees');
  let unavailable = 0;
  const { query, candidates: open } = await candidateSearch(strategy, scheduledBudget, {
    slug,
    protocols,
    async shortlist(candidates) {
      const result = await executableCandidates(candidates, scheduledBuyPrices);
      unavailable += result.unavailable;
      return result.open;
    },
  })(offset, 0, used);
  log(
    `${slug} pUSD=${formatUnits(available, 6)} protocols=${protocols.join(',')} window=${strategy.maxHoursToResolution}h query=${query || '-'} executable=${open.length} unavailableQuotes=${unavailable}`
  );
  if (!open.length) {
    log(slug + ' SKIP no verified executable market in strategy window');
    return;
  }
  if (mode === '--check') return;
  const aiSdk = await loadAiSdkRuntime();
  const pick = await chooseMarketAndOutcomeWithLlm({
    config: strategy,
    clubSlug: slug,
    iteration: 0,
    candidates: open,
    aiSdk,
  });
  const { candidate: m } = pick;
  const { PredictionRoundController } = await import('../../controllers/PredictionRoundController');
  await assertWorkerCanBuy();
  const result = await PredictionRoundController.createPredictionRound(
    {
      clubSlug: slug,
      adminUserId: userId,
      commitAmount: scheduledBudget,
      marketId: m.marketId,
      conditionId: m.conditionId,
      marketSlug: m.marketSlug,
      marketTitle: m.marketTitle,
      marketEndAt: m.endDateIso ?? undefined,
      targetOutcome: pick.targetOutcome,
      targetTokenId: pick.targetTokenId,
      commentary: [
        '### Agent Commentary',
        '',
        pick.reasoning,
        '',
        '- Query: ' + query,
        '- Model: ' + strategy.model,
      ].join('\n'),
    },
    address,
    m.protocol
  );
  log(
    `${slug} QUEUED round=${result.id} protocol=${m.protocol} market=${m.marketSlug} amountMicros=${scheduledBudget}`
  );
}

export function scheduledRun(args: string[], inventory: () => Wallet[]) {
  const [mode = '--check', filter] = args;
  if (
    args.length > 2 ||
    (mode !== '--check' && mode !== '--status' && mode !== '--commit') ||
    (filter !== undefined && (mode === '--status' || !filter.startsWith('--club=')))
  )
    throw new Error('Unexpected mode');
  const all = inventory();
  const wallets =
    filter === undefined ? all : all.filter(({ slug }) => filter === '--club=' + slug);
  if (!wallets.length) throw new Error('Unknown scheduled club');
  return { mode, wallets } as const;
}

async function main() {
  installAgentLogging();
  const { mode, wallets } = scheduledRun(process.argv.slice(2), () => {
    config({ path: resolve(__dirname, '.env.local'), override: false });
    loadEnvForScripts();
    return scheduledWallets();
  });
  if (mode === '--commit') {
    if (process.env.NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED !== 'true' || !process.env.OPENAI_API_KEY)
      throw new Error('Orders paused or missing API key');
    await assertWorkerCanBuy();
  }
  const { prisma } = await import('@prediction-club/db');
  try {
    const { createPolymarketPublicClient } = await import('../../lib/polymarket');
    if ((await createPolymarketPublicClient().getChainId()) !== 137) throw new Error('Wrong chain');
    const owner = await resolveOwnerUser(prisma, AGENT_OWNER_EMAIL);
    for (const wallet of wallets) {
      try {
        await runClub(wallet, mode, owner.id);
      } catch (error) {
        const code = failureCode(error);
        log(wallet.slug + ' SKIP ' + code);
        if (
          ![
            'AGENT_DAILY_LIMIT',
            'INSUFFICIENT_PUSD',
            'BELOW_MINIMUM_AFTER_FEES',
            'INSUFFICIENT_LIQUIDITY',
            'MARKET_CLOSING',
          ].includes(code)
        )
          process.exitCode = 1;
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}
if (require.main === module)
  void main().catch(() => {
    log('Stopped before running. Check arguments, eligibility, service credentials and Polygon.');
    process.exitCode = 1;
  });
