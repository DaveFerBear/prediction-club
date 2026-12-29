import { prisma } from '@prediction-club/db';
import {
  isXAccountRoster,
  parseXAccountRoster,
  priorityReport,
  rankAccounts,
} from '@prediction-club/shared/predictions';
import { apiError, apiResponse, unauthorizedError, validationError } from '@/lib/api';
import { predictorAuth, readPredictionBody } from '@/lib/internal-predictions';

export const dynamic = 'force-dynamic';

function unavailable() {
  return apiError('PREDICTOR_UNAVAILABLE', 'The Predictor account roster is unavailable.', 503);
}

function denied(request: Request) {
  const auth = predictorAuth(request.headers.get('authorization'));
  if (auth === 'unauthorized') return unauthorizedError();
  if (auth !== 'authorized' || !isXAccountRoster(process.env.PREDICTOR_CLUBS_JSON))
    return unavailable();
}

export async function GET(request: Request) {
  const error = denied(request);
  if (error) return error;
  try {
    const rows = await prisma.xAccount.findMany({
      orderBy: { authorId: 'asc' },
      select: {
        authorId: true,
        handle: true,
        status: true,
        pollMinutes: true,
        pollOverrideMinutes: true,
        club: { select: { slug: true } },
      },
    });
    const roster = {
      total: rows.length,
      held: rows.filter((r) => r.status === 'DISABLED').length,
      accounts: rows
        .filter((r) => r.status !== 'DISABLED')
        .map((r) => ({
          authorId: r.authorId,
          handle: r.handle,
          clubSlug: r.club?.slug,
          minutes: r.pollOverrideMinutes ?? r.pollMinutes,
          override: r.pollOverrideMinutes !== null,
        })),
    };
    parseXAccountRoster(roster);
    return apiResponse(roster);
  } catch {
    return unavailable();
  }
}

// Once per day. Never accept a requested interval, new identity, club or trade from the worker.
export async function PATCH(request: Request) {
  const error = denied(request);
  if (error) return error;
  const parsed = priorityReport.safeParse(await readPredictionBody(request, 256 * 1024));
  if (!parsed.success || Math.abs(Date.parse(parsed.data.asOf) - Date.now()) > 5 * 60_000)
    return validationError('Invalid or stale account activity.');
  const report = parsed.data;
  const asOf = new Date(report.asOf);
  try {
    const updated = await prisma.$transaction(
      async (tx) => {
        const accounts = await tx.xAccount.findMany({
          where: { status: { in: ['ACTIVE', 'DORMANT'] } },
          select: {
            authorId: true,
            handle: true,
            status: true,
            historicalMatches: true,
            historicalFastMatches: true,
            postsPerDay: true,
            pollOverrideMinutes: true,
          },
        });
        const schedule = rankAccounts(accounts, report);
        // One parameterized write for the whole roster. A delayed report cannot undo a newer one.
        return tx.$executeRaw`
        UPDATE "XAccount" AS a
        SET "predictionVelocity" = p."predictionVelocity",
            "pollMinutes" = p."pollMinutes",
            "status" = CASE WHEN p.reactivate AND a.status = 'DORMANT'
                            THEN 'ACTIVE'::"XAccountStatus" ELSE a.status END,
            "lastPredictionAt" = GREATEST(a."lastPredictionAt", p."lastPredictionAt"),
            "priorityUpdatedAt" = ${asOf}, "updatedAt" = CURRENT_TIMESTAMP
        FROM jsonb_to_recordset(${JSON.stringify(schedule)}::jsonb) AS p(
          "authorId" text, "pollMinutes" int, "predictionVelocity" float8,
          "lastPredictionAt" timestamp, reactivate boolean)
        WHERE a."authorId" = p."authorId" AND a.status <> 'DISABLED'
          AND (a."priorityUpdatedAt" IS NULL OR a."priorityUpdatedAt" < ${asOf})
      `;
      },
      { isolationLevel: 'Serializable' }
    );
    return apiResponse({ asOf: report.asOf, updated });
  } catch {
    return unavailable();
  }
}
