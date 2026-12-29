-- CreateEnum
CREATE TYPE "XAccountStatus" AS ENUM ('ACTIVE', 'DORMANT', 'DISABLED');

-- CreateTable
CREATE TABLE "XAccount" (
    "id" TEXT NOT NULL,
    "authorId" TEXT,
    "handle" TEXT NOT NULL,
    "clubId" TEXT,
    "status" "XAccountStatus" NOT NULL,
    "holdReason" TEXT,
    "historicalMatches" INTEGER NOT NULL DEFAULT 0,
    "historicalFastMatches" INTEGER NOT NULL DEFAULT 0,
    "postsPerDay" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "predictionVelocity" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "pollMinutes" INTEGER NOT NULL DEFAULT 240,
    "pollOverrideMinutes" INTEGER,
    "lastPredictionAt" TIMESTAMP(3),
    "priorityUpdatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "XAccount_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "XAccount_handle_format" CHECK ("handle" ~ '^[A-Za-z0-9_]{1,15}$'),
    CONSTRAINT "XAccount_authorId_format" CHECK ("authorId" ~ '^[1-9][0-9]{0,29}$'),
    CONSTRAINT "XAccount_pollMinutes_check" CHECK ("pollMinutes" IN (0, 20, 40, 240, 1440)),
    CONSTRAINT "XAccount_pollOverrideMinutes_check" CHECK ("pollOverrideMinutes" IN (20, 40, 240, 1440)),
    -- Disabling a row preserves its last schedule and any manual override.
    -- Every roster reader must filter out DISABLED before applying overrides.
    CONSTRAINT "XAccount_enabled_check" CHECK (
        "status" = 'DISABLED' OR (
            "authorId" IS NOT NULL AND "clubId" IS NOT NULL
            AND "holdReason" IS NULL AND "pollMinutes" > 0
        )
    ),
    CONSTRAINT "XAccount_metrics_check" CHECK (
        "historicalMatches" >= 0 AND "historicalFastMatches" >= 0
        AND "postsPerDay" >= 0 AND "postsPerDay" < 'Infinity'::float8
        AND "predictionVelocity" >= 0 AND "predictionVelocity" < 'Infinity'::float8
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "XAccount_authorId_key" ON "XAccount"("authorId");

-- CreateIndex
CREATE UNIQUE INDEX "XAccount_handle_key" ON "XAccount"("handle");

-- Preserve the display spelling while rejecting case variants of the same handle.
CREATE UNIQUE INDEX "XAccount_handle_lower_key" ON "XAccount"(lower("handle"));

-- CreateIndex
CREATE INDEX "XAccount_clubId_idx" ON "XAccount"("clubId");

-- AddForeignKey
ALTER TABLE "XAccount" ADD CONSTRAINT "XAccount_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "Club"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
