-- Additive only. Existing reservations and historical settlements stay intact.
ALTER TABLE "ClubWallet" ADD COLUMN "pendingFunding" JSONB;
ALTER TABLE "PredictionRoundMember"
  ADD COLUMN "orderDigest" TEXT,
  ADD COLUMN "orderTradeIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "filledShares" TEXT;
CREATE UNIQUE INDEX "PredictionRoundMember_orderDigest_key" ON "PredictionRoundMember"("orderDigest");
