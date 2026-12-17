CREATE TYPE "WithdrawalStatus" AS ENUM ('PENDING', 'CONFIRMED', 'FAILED');

CREATE TABLE "Withdrawal" (
    "id" TEXT NOT NULL,
    "clubWalletId" TEXT NOT NULL,
    "safeAddress" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "fromBlock" BIGINT NOT NULL,
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'PENDING',
    "txHash" TEXT,
    "relayId" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Withdrawal_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Withdrawal_clubWalletId_fkey" FOREIGN KEY ("clubWalletId") REFERENCES "ClubWallet"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Withdrawal_txHash_key" ON "Withdrawal"("txHash");
CREATE UNIQUE INDEX "Withdrawal_clubWalletId_nonce_key" ON "Withdrawal"("clubWalletId", "nonce");
CREATE INDEX "Withdrawal_status_updatedAt_idx" ON "Withdrawal"("status", "updatedAt");
