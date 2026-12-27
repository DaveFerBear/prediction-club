import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

// Global singleton for Prisma Client
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
  // Reuse web connections across the homepage's 30-second refresh interval.
  idleTimeoutMillis: process.env.NEXT_RUNTIME === 'nodejs' ? 60_000 : undefined,
});

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

// Serialize new submissions under the club lock. The short hold is independent
// of receipt recovery, so a lost relay response cannot freeze other operations.
export const SAFE_SUBMISSION_WINDOW_MS = 5 * 60_000;
export async function hasRecentRedemption(
  tx: Prisma.TransactionClient,
  clubId: string,
  userId: string
) {
  return !!(await tx.predictionRoundMember.findFirst({
    where: {
      userId,
      predictionRound: { clubId },
      redemptionAttempt: { path: ['startedAt'], gt: Date.now() - SAFE_SUBMISSION_WINDOW_MS },
    },
    select: { id: true },
  }));
}

// Re-export Prisma types
export * from '@prisma/client';

// Export the client instance as default
export default prisma;
