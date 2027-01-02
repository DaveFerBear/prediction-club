# Production P&L audit

Run `yarn workspace @prediction-club/chainworker pnl:audit` from the repository root. This is a dry run with no write mode. It runs the [restricted reader](../../../../.codex/skills/db-readonly-sql/references/setup.md) against the production connection specified by `DATABASE_READONLY_URL`. Use the ignored root `.env` or the calling environment. It never reads the application database URL as a fallback.

The reader needs SELECT access to these columns in the public schema. No migration is needed. The standard reader setup grants only a subset. The database owner should confirm access before running the audit.

| Table                 | Columns                                                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Club                  | id, slug                                                                                                                                                                                                |
| PredictionRound       | id, clubId, status, stakeTotal, settledAt, conditionId, targetTokenId, createdAt                                                                                                                        |
| PredictionRoundMember | predictionRoundId, userId, settledAt, commitAmount, payoutAmount, pnlAmount, redeemedAmount, orderId, orderStatus, orderSizeMatched, orderTakingAmount, orderCreatedAt, orderTxHashes, redemptionTxHash |
| LedgerEntry           | predictionRoundId, userId, clubId, type, asset, amount, safeAddress, txHash                                                                                                                             |

The [fixed query](positions.sql) joins by user ID inside PostgreSQL. No user ID, customer contact information, wallet key, credential, or signing payload is returned. Keep any export private because the query result includes public transaction hashes and Safe addresses. Club summaries omit both.

## Version and scope

The production image audited on January 2, 2027 bundled an earlier standalone tool. Its seven files are preserved at `dccb6bd76e82`. This version adds support for verified 50/50 payouts. Neither version is invoked by the Chainworker polling loop. Run the CLI from a full checkout because the restricted database reader lives outside the worker image.

## Running and reading the report

For JSON alone, use `node --import tsx apps/chainworker/src/scripts/reconcile-pnl.ts` from the repository root. The reader runs the same ordered SELECT in pages of up to 500 rows and rolls each transaction back. It checks a fingerprint of all selected rows between pages. If the data changes during pagination, rerun the audit.

Alternatively, a trusted operator can privately export the full result of [positions.sql](positions.sql) as a single JSON array. Keep every column, including `total`, `fingerprint` and `readAt`, preserve numbers represented as strings, and keep nested arrays as JSON. Use `--input /absolute/path/to/private.json` to skip the database. Export metadata detects missing pages or mixed snapshots. It does not authenticate an export.

Both modes require a configured HTTPS Polygon RPC. There is no signing, wallet client, relayer, CLOB login, or transaction submission step. The public client allows only chain ID, block, receipt, log and read-only contract calls. It pins a finalized Polygon block and checks canonical receipts. If buy hashes are missing, a search by exact order hash covers up to 512 blocks starting 90–120 seconds before the order timestamp, falling back to round creation time. Fills outside that range may remain unverified.

The report covers all historical rounds. Each member count denotes a member's participation in one round. Amounts use integer arithmetic, displayed as decimal strings with up to six places. pUSD and USDC.e are combined at face value. No mark-to-market, currency conversion or gas expense is included.

- `recordedPnl` sums payout minus commitment for settled positions, including legacy settlement timestamps. Open, cancelled and released positions are excluded.
- `storedMinusRecorded` compares stored member P&L to that calculation. `ledgerMinusRecorded` compares signed commitments, adjustments and payouts on the same members. Unmatched ledger groups and nonzero balances on cancelled or released positions are reported separately. Deposits, withdrawals and adjustments unrelated to rounds are out of scope.
- `verifiedMembers` counts positions with both a documented purchase and a verifiable settlement. Purchases require exchange fills, Safe collateral and share transfers, and matching recorded share quantities. Wins and 50/50 splits require a later receipt for the matching shares and payout. For a split, the finalized CTF payout numerators must be equal and positive and sum to the denominator. The Safe must redeem the exact purchased share quantity and receive half that quantity rounded down to whole collateral base units. A verified binary loss has a zero payout. Ambiguous or shared receipts, conflicting quantities, incomplete evidence and unsupported outcomes stay unresolved.
- `verifiedDelta` equals `verifiedPnl` minus `recordedOnVerified`. Positive means recorded profit was too low on that subset. `verifiedCostEffect` and `verifiedPayoutEffect` sum to this difference. A null delta means no position could be fully verified. Always check `unresolvedMembers` before interpreting a zero or extrapolating to the club.
- `costEffectOnPnl` compares recorded and actual costs on all settled positions with verified purchases, including those with unresolved payouts. It overlaps the verified delta. Do not add them together.
- `issues` counts reasons for settled positions. `exceptions` also includes open positions with issues and unmatched ledger groups. Round and member references are pseudonymous. Keep detailed reports private.
