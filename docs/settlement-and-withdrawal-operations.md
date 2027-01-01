# Settlement and withdrawal operations

## Rollout

1. Use Node 22.12+ and Yarn 1. Check `yarn test`, `yarn typecheck` and `yarn build` on the release branch. The [test guide](../tests/regression/README.md) describes local PostgreSQL requirements.
2. Confirm the target database and its outstanding migrations. This release adds nullable `PredictionRoundMember.redemptionAttempt` and the `Withdrawal` table, enum and indexes. It leaves existing balances and settlement rows intact. With the intended `DATABASE_URL` exported, the database operator runs the following from the repository root.

   ```sh
   DATABASE_URL="${DATABASE_URL:?Set the intended database URL first}" yarn db:migrate
   yarn db:generate
   ```

3. Retain the current image and configuration for rollback. Replace the worker first, with exactly one instance active. Preserve the intended `CHAINWORKER_MODE`. Check completed polls and the failure count. Both modes reconcile withdrawals and settle predictions. Only full mode executes new orders.
4. Roll out the web build after verifying the worker. Preserve the intended order switch. Configure `NEXT_PUBLIC_GOOGLE_CLIENT_ID` at build time and runtime, `APP_SESSION_SECRET`, Turnkey credentials and organization, builder credentials and HTTPS relayer. Web and worker need Polygon RPC. The worker uses finalized blocks, historical Safe nonce reads, event logs and receipts.
5. Exercise sign-in and both withdrawal confirmations in a controlled environment with a linked Google identity and user-controlled receiving wallet. Check one finalized receipt against one ledger debit. An actual submission moves funds. Local tests use simulated external services.

The web login now verifies Google credentials and rejects requests that supply Turnkey IDs in place of an identity token. Withdrawal also requires a fresh Google confirmation bound to a short-lived browser key, Turnkey identity and signature checks, and a signature from the receiving wallet. See [Google token verification](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token), [Turnkey OAuth login](https://docs.turnkey.com/api-reference/activities/login-with-oauth) and [raw signing](https://docs.turnkey.com/api-reference/activities/sign-raw-payload).

**Key permissions** — The withdrawal route uses the member’s interactive authorization. Existing provisioning can register the server API key on a Turnkey root user. Review deployed root and delegated access separately before relying on provider-enforced separation. This release does not rotate keys or change those policies.

## Recovery

- **Round status** — A non-cancelled round with a settlement timestamp counts as settled even if its historical status says `RESOLVED`. No backfill or second payout is needed for a correctly recorded settlement. After approval the treasury follows the specific round until settlement.
- **Orders** — The original COMMIT holds the full budget until the worker verifies the order, trades and finalized Polygon fills. Each member’s final cost includes fees. The worker posts unused budget once as an ADJUSTMENT, retains the filled shares and reduces the round stake. A failed trade or definite rejection releases unfilled funds. The worker confirms each purchase before submitting the next member’s order.
- **Uncertain submissions** — A timeout or an empty order lookup leaves the reservation in place. Look up the signed order digest and reconcile it with exchange and Polygon evidence. Never clear the marker or retry on the strength of a timeout.
- **Redemptions** — After checking the winning tokens, Safe, balance, approvals and a successful simulation, the worker checkpoints the prepared Safe transaction hash before relay submission. A finalized receipt posts one wallet’s credit and closes that stake in the same database transaction. Other wallets can settle independently. It recovers a missing ID only from a unique metadata match, then checks the expected call, position and payout. A missing match, conflicting evidence or overlapping claims for one Safe and condition, including previously settled estimates, require review. Check the relay history and Polygon receipt before any manual correction. A zero position alone is insufficient.
- **Withdrawals** — An active member can withdraw pUSD or legacy USDC.e directly on Polygon. The first confirmed receiving address is pinned across clubs at reservation time, even if the transfer later fails. The panel supports a personal wallet that can sign messages. There is no automatic conversion or self-service address change.
- **Pending transfer** — Match the Safe transaction hash in `Withdrawal.id` with execution logs. The Polygon transaction hash is a different identifier. The observer verifies the finalized execution, exact token, sender, recipient and amount before recording a single debit. It can recover without a relay ID. A verified failure or replacement releases the hold. Uncertain outcomes stay pending.
- **Retry** — Recent withdrawals and redemptions defer competing new submissions on that wallet for five minutes. After five minutes the member can reauthorize the same pending transfer only while the Safe nonce is unchanged. The timer never confirms, cancels or rebroadcasts a transaction on its own.

If the web release needs to roll back, pause new submissions and keep a compatible observer running until pending receipts reconcile. Older writers do not account for pending withdrawals. Preserve both schema additions and all recovery markers.
