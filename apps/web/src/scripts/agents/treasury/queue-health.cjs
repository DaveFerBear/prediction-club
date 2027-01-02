// Log only aggregate intake and approval counts, including when no Safe is approved.
const { prisma } = require('@prediction-club/db');
const { approvedClubIds } = require('./src/scripts/agents/funding-policy.ts');
(async () => {
  const ids = approvedClubIds('auto');
  const open = { processedAt: null, expiresAt: { gt: new Date() } };
  const [active, allowed, transfers] = await Promise.all([
    prisma.predictionFundingRequest.count({ where: open }),
    ids.length
      ? prisma.predictionFundingRequest.count({ where: { ...open, clubId: { in: ids } } })
      : 0,
    prisma.treasuryTransfer.count(),
  ]);
  console.log(
    '[treasury] active=' +
      active +
      ' approvedClubs=' +
      ids.length +
      ' eligibleByClub=' +
      allowed +
      ' transfers=' +
      transfers
  );
})()
  .catch(() => {
    console.error('[treasury] queue check failed');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
