-- Existing rows have no pending relay. Never infer submission from a zero balance.
ALTER TABLE "PredictionRoundMember" ADD COLUMN "redemptionAttempt" JSONB;
