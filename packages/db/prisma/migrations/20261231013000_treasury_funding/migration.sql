BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "PredictionFundingRequest" (
    "id" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "PredictionFundingRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TreasuryTransfer" (
    "txHash" TEXT NOT NULL,
    "predictionId" TEXT,
    "clubId" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "agentUserId" TEXT NOT NULL,
    "sender" TEXT NOT NULL,
    "safe" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "approvedBy" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL,
    "reservedAt" TIMESTAMP(3) NOT NULL,
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "TreasuryTransfer_pkey" PRIMARY KEY ("txHash")
);

-- CreateIndex
CREATE INDEX "PredictionFundingRequest_processedAt_expiresAt_idx" ON "PredictionFundingRequest"("processedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "PredictionFundingRequest_clubId_idx" ON "PredictionFundingRequest"("clubId");

-- CreateIndex
CREATE UNIQUE INDEX "TreasuryTransfer_predictionId_key" ON "TreasuryTransfer"("predictionId");

-- CreateIndex
CREATE INDEX "TreasuryTransfer_reservedAt_idx" ON "TreasuryTransfer"("reservedAt");

-- CreateIndex
CREATE INDEX "TreasuryTransfer_confirmedAt_idx" ON "TreasuryTransfer"("confirmedAt");

-- AddForeignKey
ALTER TABLE "PredictionFundingRequest" ADD CONSTRAINT "PredictionFundingRequest_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "Club"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TreasuryTransfer" ADD CONSTRAINT "TreasuryTransfer_predictionId_fkey" FOREIGN KEY ("predictionId") REFERENCES "PredictionFundingRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Bound even a malformed journal write. Prisma stores timestamps in UTC.
ALTER TABLE "TreasuryTransfer" ADD CONSTRAINT "TreasuryTransfer_amount_check" CHECK (
  "amount" > 0 AND "amount" <= CASE WHEN "predictionId" IS NULL THEN 5000000 ELSE 1100000 END
);
CREATE UNIQUE INDEX "TreasuryTransfer_one_per_club_day"
  ON "TreasuryTransfer" ("clubId", ("reservedAt"::date));
CREATE UNIQUE INDEX "TreasuryTransfer_one_outstanding"
  ON "TreasuryTransfer" ((1)) WHERE "confirmedAt" IS NULL;

COMMIT;
