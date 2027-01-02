# Club Agents Scripts

The [six-club scheduler](#scheduled-predictions) and the individual `run-agent.ts` command share the strategies in `agents.json`.

## Scheduled predictions

```bash
yarn agent:schedule --check
yarn agent:schedule --status
```

The default check reads wallet and market readiness without calling an AI provider or creating a round. Status shows today's rounds and older pending attempts. A queued round is awaiting Chainworker. Check the order ID and status for the exchange result.

The UTC timer runs one strategy every four hours. It passes `--commit --club=<slug>` to the runner for that slot. The schedule is limited to the six named agents in `packages/shared/src/agent-policy.ts` and their pinned Safe addresses. Each can submit at most one prediction per UTC day, with a 1.10 pUSD budget including fees. The daily maximum across six clubs is 6.60 pUSD. OpenAI usage is separate. The club lock serializes the daily check with the reservation. Even cancelled attempts count, and an older pending submission blocks another attempt.

Only the agent administrator participates in scheduled orders. The runner never enrolls other members, provisions wallets, refreshes approvals or draws on the funding wallet. It checks current approvals and reserved funds. Clubs without available funds or qualifying markets skip that run. The schedule supports CTF and, when enabled, Protocol V2 binary and negative-risk markets. The individual CLI and manual web orders stay on CTF. The runner checks live asks and fees for both outcomes, shows only executable choices to the model and rechecks the chosen side before reserving. The fill-or-kill BUY uses 1.00 pUSD in principal. The remaining 0.10 covers fees. Finalized receipts determine actual cost and release unused funds. Verified 50/50 splits pay half per share. Conflicting receipts require review.

| UTC slot | Club              | Maximum hours to resolution |
| -------- | ----------------- | --------------------------: |
| 01:44    | OpenAI Predicts   |                          24 |
| 05:44    | HFT Gods          |                           1 |
| 09:44    | Daily Sports      |                          72 |
| 13:44    | Macro Pulse       |                          48 |
| 17:44    | Crypto Vol Swing  |                          24 |
| 21:44    | US Politics Daily |                          72 |

Each club gets one scheduled opportunity per UTC day. If that club skips or misses its slot, it waits until its next daily slot. The timer never tries a second club as a substitute. The agent still checks the daily limit inside the transaction during a manual retry or schedule change.

Use `AGENT_PROTOCOL_V2=true yarn agent:schedule --check` for a non-trading dual-protocol check. Append `--club=hft-gods` to `--check` or `--commit` to select one configured club. A live commit uses the eligible operator's environment. A `QUEUED` result reserves funds. A `CONFIRMED` order has passed the exchange and Polygon checks.

### Service operations

The timer and the one-club selector are generated together by [the installer](install-agent-timer.sh). The service checks the current UTC hour and minute. Delayed starts outside a scheduled minute exit without running the agent. The existing pinned runner accepts the club filter, so this schedule change requires no image rebuild. The exact December runner source is preserved at `587a310bff91` for reproducing the deployed image. Use that revision for the runner build only. The integrated branch retains newer web code and the treasury schema.

Build `runner.Dockerfile` from the repository root with BuildKit and the adjacent allowlist. Load the image on the existing eligible operator's VM. The service uses an immutable image ID, a read-only container and the root-only file `/etc/prediction-club-agents/runner.env`. The initial installer `install-runner-env.py` reads JSON on standard input with only `OPENAI_API_KEY` and `AGENT_WRAP_SAFES_JSON` (a JSON string). It reuses the existing worker's database, RPC and optional builder code on that host. It refuses to overwrite an existing file. Never provide the scheduler with wallet signing keys.

Set the same `AGENT_WRAP_SAFES_JSON` map on Chainworker. Keep the OpenAI key confined to the runner. On the tested worker set `AGENT_PROTOCOL_V2=true` for the scheduled BUY path. Verify full mode, successful polls, receipt accounting and exchange eligibility before setting `AGENT_PROTOCOL_V2=true` in the runner environment. For a rollback, disable the timer first, reconcile pending attempts and keep V2 settlement available for any open positions. Keep the previous worker image and run only one worker at a time.

Use the same service and timer names when replacing the old all-club schedule. Wait for any active run to finish and save the previous units before installation. Run the following as root on the worker with `image` set to the reviewed runner image ID. The hour selects the offset in a four-hour cycle and the minute applies to every slot.

```bash
bash install-agent-timer.sh "$image" 01 44 prepare
systemctl cat prediction-club-agents.timer prediction-club-agents.service
```

Preparation disables the old timer when the units change. Review the six UTC slots, the required `--club` filter and a non-trading `--check` inside that image. Then run `bash install-agent-timer.sh "$image" 01 44 enable`. Verify the next scheduled UTC slot. The service requires a healthy full-mode Chainworker and checks order eligibility.

```bash
sudo systemctl list-timers prediction-club-agents.timer
sudo journalctl -u prediction-club-agents.service -n 50 --no-pager
sudo systemctl disable --now prediction-club-agents.timer
```

The last command stops future checks. A running job and previously queued orders can still finish.

## Prerequisites

- Database configured (`DATABASE_URL`)
- Service owner user `predictionclubagent@gmail.com` exists in DB
- Service owner has completed Turnkey sign-in (has `turnkeySubOrgId`)
- Only the isolated treasury process needs `AGENT_TAP_PRIVATE_KEY` for authorized transfers.

For LLM selection, install AI SDK packages in web workspace:

```bash
yarn workspace @prediction-club/web add ai @ai-sdk/openai @ai-sdk/anthropic @ai-sdk/google
```

Set at least one provider key:

- OpenAI: `OPENAI_API_KEY`
- Anthropic: `ANTHROPIC_API_KEY`
- Gemini: `GOOGLE_GENERATIVE_AI_API_KEY`

## Configure Agents

Edit:

- `apps/web/src/scripts/agents/agents.json`

Each agent defines:

- `id`, `name`, `enabled`
- `clubSlug`
- optional `clubName`, `clubDescription`, `clubIsPublic` (used if the club must be auto-created)
- `provider`, `model`, `persona`
- strategy defaults: `queryPool`, `maxMarketsPerQuery`, `temperature`, `defaultCount`, `defaultAmountUsdc`
- optional strategy filter: `maxHoursToResolution` (hard filters markets by resolution horizon before LLM selection)

Shared treasury tap policy (applies to all agents) lives in:

- `apps/web/src/scripts/agents/agent-funding-config.ts`

## Run Agent

Preview mode reads an existing club and skips wallet provisioning and approvals.

```bash
yarn agent:run --agent=openai-predicts --mode=preview
```

Commit mode requires an eligible order service and an explicit `NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED=true` opt-in. When orders are paused, it exits before creating a club or provisioning a wallet. Preview remains available.

```bash
yarn agent:run --agent=openai-predicts --mode=commit
```

or directly:

```bash
npx tsx apps/web/src/scripts/agents/run-agent.ts --agent=openai-predicts --mode=preview
```

## Fund Agent Treasuries

**Funding is off by default.** The treasury worker transfers Polygon pUSD to the designated agent's Safe. Each member has a separate wallet. Ordinary member wallets, club creation, wallet provisioning, token conversion, approvals and order submission are outside this command. A deposit does not publish a prediction. The [Predictor endpoint](../../../../../docs/prediction-service.md#optional-auto-funding) stays log-only unless the web operator opts into intake.

### What changed

Both paths use [one funding decision](agent-funding.ts), [authorization policy](funding-policy.ts), [budget check](funding-budget.ts) and [receipt verifier](funding-transfer.ts). Older versions of `agent:fund` automatically provisioned missing wallets and could pay several clubs on a bare invocation. Retire those versions before granting the new runner signing access. A bare invocation now previews eligible manual agents. No scope is inherited from an earlier configuration.

| Rule                    | Automatic                                                            | Manual                                                                         |
| ----------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Source                  | Unprocessed, unexpired Predictor request                             | One explicitly selected enabled strategy from `agents.json` for live execution |
| Required operator scope | `auto`                                                               | `manual`                                                                       |
| Amount                  | Shortfall to 1.10 pUSD available for a 1 pUSD buy plus fees          | Restore gross balance to 5 pUSD only below 2 pUSD                              |
| Per club                | One transfer per UTC day across both paths                           | Same                                                                           |
| Treasury                | 20 pUSD per UTC day and 300 per UTC calendar month across both paths | Same                                                                           |

These are **funding** limits. They do not limit trades made with a funded balance. Gas is separate. Both paths simulate the transfer and cap gas at 200,000 units and 0.05 POL. `AGENT_TAP_MAX_GAS_WEI` can lower that cap or stop new payments with `0`. Change [the constants](agent-funding-config.ts) and review the database constraints together if the limits ever change.

### Prepare an isolated runner

1. Use a dedicated OS account and a trusted checkout with locked dependencies, a generated Prisma client and built shared package. Run commands below from the repository root. The database owner reviews pending migrations before applying them. The worker requires `20261218024500_confirmed_order_accounting`, `20261229182000_x_account` and `20261231013000_treasury_funding`. If history differs, reconcile it before enabling intake. Never reset a shared database.
2. Supply `DATABASE_URL`, `POLYGON_RPC_URL` (HTTPS, Polygon mainnet), `AGENT_FUNDING_ORIGINS_FILE` and `AGENT_FUNDING_POLICY_FILE` directly to the treasury process. Keep operator files outside the checkout in directories that web, Predictor and the service account cannot write. Use absolute paths to regular files, no symlinks, no group or other write access. For example, use a root-owned directory and root-owned files readable by the runner's group. Replace each file atomically. Each file is limited to 2 MiB and uses plain ASCII JSON tokens with unique keys.
3. Keep `AGENT_TAP_PRIVATE_KEY` in the treasury process's secret environment only for authorized execution. No key is required to preview or reconcile. The funding command does not load script or web dotenv files. Do not give the key or policy write access to Predictor, the web application, the strategy scheduler or Chainworker. Use a dedicated funding account with a limited balance and one writer. Stop other tap operations, including conversions, while automatic funding runs.
4. For automatic funding set `NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED=true` in the isolated runner only when the order service is eligible and enabled. Use the same builder code as the order service if one is configured. The runner independently checks its host's eligibility before a quote. This flag alone cannot move funds. Set `PREDICTOR_FUNDING_QUEUE_ENABLED=true` on web with the database roster only when you intend to collect funding requests. Static rosters and older log lines cannot create requests.

The database owner can use these commands after reviewing the migration history.

```sh
(cd packages/db && npx prisma migrate status)
# After reviewing the full pending list
yarn db:migrate
yarn db:generate
yarn workspace @prediction-club/shared build
```

### Enroll and revoke a club

Create two separate operator files. These are synthetic examples. No club is approved by default.

**Origins** at `AGENT_FUNDING_ORIGINS_FILE` lists reviewed creation records. Confirm each original production `Club.id` and `createdByUserId` against the team's creation history. A current membership, X binding, display name or slug cannot prove origin. If the evidence is missing, leave the club out.

```json
{
  "trustedCreatorIds": ["founder-id"],
  "clubs": [{ "clubId": "original-club-id", "creatorId": "founder-id" }]
}
```

**Designations** at `AGENT_FUNDING_POLICY_FILE` authorizes a subset. Verify the `User.id` for `predictionclubagent@gmail.com` and its already provisioned `ClubWallet.polymarketSafeAddress` independently. Pin the tap's public sender address. Set `approvedAt` to the actual approval time in UTC. The worker rejects a queued request created before its current approval. Each club and Safe can appear only once. A mismatched origin, malformed policy or duplicate destination blocks the entire policy.

```json
{
  "enabled": false,
  "sender": "0x2222222222222222222222222222222222222222",
  "approvals": [
    {
      "clubId": "original-club-id",
      "creatorId": "founder-id",
      "agentUserId": "agent-user-id",
      "safe": "0x1111111111111111111111111111111111111111",
      "scope": "auto",
      "approvedBy": "operator@example.com",
      "approvedAt": "2026-12-31T00:00:00Z"
    }
  ]
}
```

To enroll a batch, review the ID and Safe pairs, then add only the approved entries. Keep independent copies of the reviewed origins and approval history. A changed wallet requires a new review and timestamp. To revoke, remove the designation. To pause all transfers, atomically set `enabled` to `false` and stop the timer. The worker rereads both files at authorization, before signing and before broadcast. A submitted transfer can still settle. Disabling web intake alone leaves prior requests eligible until they expire.

### Preview, then operate

For a keyless rehearsal on an isolated runner, use the reviewed production-shaped files with `enabled: true` and **omit the signing key**. Keep scheduled execution stopped. A disabled policy rejects even previews. The worker prints one decision per candidate. A preview makes no writes, acquires no durable reservation and signs nothing. Each preview checks the current budget independently. A later execution recalculates all checks.

```sh
yarn agent:fund --auto
yarn agent:fund --agent=openai-predicts --dry-run
yarn agent:fund --club-slug=openai-predicts --dry-run
```

The queue worker checks the original account binding, X post timestamp, market terms, side, trading approvals, live CTF v1 liquidity and fees. It skips processed and expired requests and refuses to sign within two minutes of expiry. An unsettled round for that condition blocks funding. Pending buy reservations reduce available pUSD. A pending withdrawal, an unconfirmed submitted order or an overdrawn account defers the decision. The sole Safe owner, threshold, derived address, agent identity and live admin membership must still match.

**The next commands can move real pUSD.** Run only the desired command after explicit authorization. Automatic mode processes one pass, ordered by expiry. Manual execution requires one agent or club filter. A manual approval never authorizes automatic payments.

```sh
yarn agent:fund --auto --execute
yarn agent:fund --agent=openai-predicts --execute
```

For recurring checks, follow the [container service runbook](treasury/README.md). Both templates default to a keyless preview. Only the funding service may use an encrypted systemd credential after explicit approval. Keep the signing key out of shared environment files and Docker arguments. Check the journal after each change and keep exactly one treasury installation.

### Audit and recovery

- `PREVIEW` shows the recipient and transfer amount. `SUFFICIENT` means the wallet already covers its target. For automatic execution the request is then marked processed without a payment. `PROCESSED` means another attempt already handled it. `FUNDED` and `RECONCILED` include a transaction hash. A zero candidate count can mean no eligible requests or no matching approvals.
- A global PostgreSQL transaction lock serializes budget checks. A `TreasuryTransfer` record stores the signed transaction hash, actual amount in millionths of a pUSD, agent, destination, approval metadata and reservation time. `predictionId` is unique for automatic transfers. Pending reservations count against limits. `ClubWallet.pendingFunding` stores the same public transaction identity before broadcast. The runner never stores the signed bytes. A failed or ambiguous transfer blocks new ones.
- After a timeout or interrupted broadcast run `yarn agent:fund --reconcile`. This works with a disabled policy and no key. It checks the exact transaction, nonce, transfer calldata, receipt, canonical block, finality and ledger deposit. For a pre-migration checkpoint also provide the independently verified public `AGENT_TAP_ADDRESS`. Automatic execution reconciles first. Recovery never signs or resends a payment.
- On a missing, reverted or inconsistent transaction, stop execution and review the hash, sender nonce, destination, amount, finalized chain data and ledger entry. A crash before broadcast can leave a reserved but absent transaction. Never clear a checkpoint solely because time passed. Investigate `CHECK_FAILED` or policy errors before resuming. Do not paste credentials, signed bytes or raw provider errors into logs.

Run `yarn test:predictor` and `yarn test:regression` to exercise the policy, intake and transfer path with simulated external calls and disposable database fixtures.

## CLI Flags

- `--agent` (required): agent id from `agents.json`
- `--mode` (required): `preview` or `commit`
- `--count=<n>` (optional override): default from agent strategy
- `--amount-usdc=<decimal>` (optional override): default from agent strategy, minimum `1.00` pUSD
- `--provider=openai|anthropic|google` (optional override)
- `--model=<model-name>` (optional override)
- `--persona="<prompt text>"` (optional override)

Use the [funding command reference](#preview-then-operate) for `agent:fund`. The `agent:run` command uses `--mode=preview` for a non-trading check.

## Behavior

- In commit mode, if `clubSlug` does not exist, the runner creates the club first with:
  - `name`: `clubName` or agent `name`
  - `description`: `clubDescription` or default autogenerated text
  - `isPublic`: `clubIsPublic` or `false`
- Rotates through a query pool for diversity
- Fetches up to configured market cap per query
- Applies optional hard horizon filter (`maxHoursToResolution`) before LLM selection
  - For horizon-constrained agents, uses Gamma `/markets` with `end_date_min` / `end_date_max`
- Skips condition IDs used in last 7 days for the club
- Skips active condition IDs (`PENDING` / `COMMITTED`)
- Uses LLM to select one market and one valid outcome
- Validates model output strictly against candidate set
- `preview`: prints choices + rationale
- `commit`: creates `PredictionRound` entries and stores markdown commentary

## Notes

- If all iterations are skipped/failed, script exits non-zero.
- If at least one iteration succeeds, script exits zero.
- Chainworker must be running to execute and settle committed rounds.
