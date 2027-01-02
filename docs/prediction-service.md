# Predictor

**Log-only by default.** Predictor reads public X posts and replies through the authenticated TeaPaw JSON API, uses the OpenAI Agents API to match forecasts to Polymarket and submits approved interpretations to the web application. Web validates each submission and writes a structured log. With the database roster and an explicit web opt-in, it also saves a request for the [treasury worker](#optional-auto-funding) to review. Only a separately authorized worker can move treasury funds. Trading requires a separate reservation and a guarded Chainworker order.

```text
TeaPaw JSON → Predictor → POST /api/internal/predictions → web log
                  ↕                    ↑
         Sol and Astra        Fresh Polymarket rules
                  ↕
         Polymarket search

Validated submission → optional funding request → treasury worker → approved agent Safe
                              ↓                         ↑
                  First eligible match → verified agent wallet
Processed request → optional agent reservation → guarded Chainworker → Polymarket
```

[Predictor entry point](../apps/predictor/src/index.ts) · [Web route](../apps/web/src/app/api/internal/predictions/route.ts) · [Shared request and market checks](../packages/shared/src/predictions.ts) · [Offline integration test](../tests/predictor/log-only.test.cjs)

## Run and inspect

Use Node 22 and Yarn from the repository root. Run `yarn test:predictor` for the offline suite. It uses simulated upstream services and passes an actual submission through the web route, including a check with the web order flag enabled. No X, OpenAI or wallet credentials are needed for tests.

To run against live sources, provide the settings below through the two services' environments. Keep secrets out of source control and shell history. The [TeaPaw Search Pass](https://www.teapaw.org/search-pass) covers non-search profile reads. No X bearer token is used. Live matching incurs OpenAI charges. Set an appropriate budget for the project before enabling the worker. The per-session limit does not cap daily cost.

| Variable | Where | Value |
| --- | --- | --- |
| `PREDICTOR_CLUBS_JSON` | Web and Predictor | Set the same selector or explicit JSON roster on both services. Use a single line. |
| `PREDICTOR_SERVICE_TOKEN` | Predictor | Dedicated secret, 32 to 512 visible ASCII characters without spaces. Use 32 random bytes encoded as hex. |
| `PREDICTOR_SERVICE_TOKEN_SHA256` | Web | SHA-256 of the exact bearer token as a UTF-8 string, encoded as 64 hex characters. Keep the original token out of web configuration. |
| `PREDICTOR_FUNDING_QUEUE_ENABLED` | Web | Leave unset for log-only delivery. Only the exact value `true` with the `x-accounts` roster enables [funding intake](#optional-auto-funding). |
| `PREDICTOR_WEB_ORIGIN` | Predictor | HTTPS origin of web, without a path. HTTP is allowed for loopback development. |
| `TEAPAW_API_KEY` | Predictor | A dedicated Search Pass API key. Keep it in the owner-only, Git-ignored `apps/predictor/.env` file on its own line. Never set this on web or Chainworker. |
| `OPENAI_API_KEY` | Predictor | Agents API access to GPT-6.2 Sol and GPT-6.3 Astra. |
| `PREDICTOR_STATE_DIR` | Predictor | Defaults to `.cache/predictor` under the working directory. Compose mounts a persistent volume at `/var/lib/predictor`. |

### Set up the dynamic roster

The [XAccount migration](../packages/db/prisma/migrations/20261229182000_x_account/migration.sql) adds one table and its status enum. The [import](../packages/db/scripts/x-account-seed.ts) uses the bundled author IDs, [historical rates](../packages/db/scripts/x-account-history.tsv) and [initial logged matches](../packages/shared/src/x-account-bootstrap.ts). It requires 986 public clubs with an active admin membership for `predictionclubagent@gmail.com`. It creates no clubs, members or wallets. An identity or club conflict rolls back the import. Reruns leave existing priorities, holds and overrides intact.

Use `yarn db:seed:x-accounts` to preview the initial roster offline. The database owner applies the migration. If other pending migrations are unrelated, the following commands target only this file. Run them from the repo root against the intended `packages/db` datasource. Skip the first block if the migration is already recorded. If the SQL has already succeeded but recording it failed, verify the applied schema and retry only the resolve command.

```sh
(
  cd packages/db &&
  yarn prisma db execute --file prisma/migrations/20261229182000_x_account/migration.sql &&
  yarn prisma migrate resolve --applied 20261229182000_x_account
)
```

Then generate the client and import the roster.

```sh
yarn db:generate && yarn db:seed:x-accounts --apply
```

In worker logs, `predictor.json_request` records the author and whether the call is for a new head or an older page, after throttling. A successful `predictor.source_polled` records the X author ID, interval in minutes, and the current and next scheduled poll times in Unix milliseconds. Rate limits, retries, queueing and the order of reads within a scan affect actual request times.

The first import into an empty table should report 1,000 inserts and 986 clubs. Use the selector below on web and Predictor. Deploy web first. The worker preflight requests the roster and verifies an expired submission before replacing the running process.

```sh
export PREDICTOR_CLUBS_JSON='{"roster":"x-accounts"}'
```

| Initial accounts | Normal interval | Scheduled reads per day |
|---:|---|---:|
| 10 highest velocity | 20 minutes | 720 |
| 33 other priority | 40 minutes | 1,188 |
| 881 regular | 4 hours | 5,286 |
| 65 dormant | Daily reactivation check | 65 |
| 11 disabled | Off | 0 |
| **1,000** | | **7,259** |

**Roster updates.** The [internal account endpoint](../apps/web/src/app/api/internal/x-accounts/route.ts) uses the same bearer verification as prediction delivery. Predictor calls `GET /api/internal/x-accounts` at startup, hourly and after priority updates. The response includes total and held counts plus enabled authors, destinations and effective intervals. An invalid initial response stops startup. A later refresh failure preserves the last valid roster and retries next tick. Web verifies the current database binding on every submission. Directory search uses enabled accounts and public clubs. Multiple authors can share one club, as with the four All-In hosts.

**Ranking.** Predictor records only successful log receipts in its existing checkpoint, retaining the first source timestamp per author and Polymarket market ID for 30 days. No tweet text or market details are written into XAccount. The Dec 29 snapshot initializes the checkpoint with 11 receipts. The historical input covers the Sep 19–Dec 18 sample. Two overlapping questions have been removed from the historical counts. Different market IDs for equivalent questions may still count separately. Matches between the frozen snapshot and rollout are outside the initial data.

Every 24 hours the worker sends `PATCH /api/internal/x-accounts` containing timestamps, rolling author counts, latest prediction times and newly active IDs. A feed cooldown or pending job or delivery retries defer the report. Web computes and writes [priorities](../packages/shared/src/x-account-priorities.ts) in one transaction. Reports cannot override manual settings, change club ownership or enable disabled accounts. A successful update is logged as `predictor.priorities_updated`. Check `predictor.priority_update_failed` and `predictor.roster_refresh_failed` on errors.

During the first month, each unobserved day contributes one ninetieth of an author's historical matches. The top ten positive scores get 20 minutes. Ties use historical seven-day resolutions, daily post volume and handle. Other accounts with live matches, at least three historical matches during bootstrap, or at least ten sampled posts per day qualify for 40 minutes. The automatic 40-minute tier is capped at 48 to fit the worker's 30 checks per five-minute scan. A non-null `pollOverrideMinutes` takes precedence for enabled authors. Manual 20- and 40-minute assignments consume those slots first. Keep overrides within the read budget.

Dormant accounts move to four hours on new activity, unless pinned. Disabled accounts stay excluded even if an override exists. Verify ownership and set an author ID, club, valid interval and null hold reason before restoring a disabled author. The five protected and six unavailable accounts in the initial import remain disabled. The counts above exclude pagination, retries and post verification. Daily checks can miss posts near the 24-hour eligibility boundary. Timeline reads have no guaranteed availability, completeness or freshness.

### Static roster compatibility

The previous `{"roster":"fan-clubs-1000"}` selector continues to use the [bundled snapshot](../packages/shared/src/fan-accounts.ts) at 6,779 scheduled checks per day. It does not follow later database holds or overrides. Switching to this selector requires changing both services and reviewing those differences first.

For a smaller trial, both services also accept a custom JSON array like [the five-author example](../apps/predictor/clubs.example.json). Custom rosters poll every 40 minutes. Use `standard` for direct and grounded inferred matches or `strict` for direct matches only. Optional `guidance` supplies context to both agents. Web independently checks the roster and matching policy.

To calculate the verifier from the worker's gitignored environment file, run the following from the repository root. Copy the output to `PREDICTOR_SERVICE_TOKEN_SHA256` on web. Redeploy web after rotating it.

```sh
node --env-file=apps/predictor/.env -p "require('node:crypto').createHash('sha256').update(process.env.PREDICTOR_SERVICE_TOKEN).digest('hex')"
```

For local development with the required variables already exported, run `yarn predictor:start`. The worker reads its process environment. It does not load the web or Chainworker environment files.

For a separate container on a host with Docker Compose, run these commands from the repository root after configuring the worker environment.

```sh
docker compose -f apps/predictor/compose.yaml up -d --build
docker compose -f apps/predictor/compose.yaml logs -f predictor
```

The [Compose service](../apps/predictor/compose.yaml) exposes no ports, passes only the listed settings, and limits CPU, memory and log size. Run one replica per state directory. Stop it with `docker compose -f apps/predictor/compose.yaml stop predictor`. Preserve the named volume between deployments. Removing it loses progress and starts a new observation window.

### Club pictures

The [avatar map](../apps/web/src/lib/club-avatar-paths.json) pairs each slug with a public image path on `pbs.twimg.com`. The shared [All-In](https://x.com/theallinpod) club uses the podcast's logo. Browsers load the pictures directly from X's CDN with no referrer. If an image is unavailable, the club's initials or category icon appear instead.

These paths are a snapshot. To refresh one, match the profile or post author to the roster by both handle and numeric user ID. Store only the path after `https://pbs.twimg.com/profile_images/` for the 200 × 200 version. The worker does not fetch or update pictures.

### GCP deployment

Run `bash apps/predictor/deploy.sh` from the repository root with Node 22.12+, Docker Buildx and a signed-in Google Cloud CLI. The script reads the live zone and subnet of `chainworker-qro` in `prediction-club`. It targets only `predictor-qro` and checks its service label, SSH policy and service account before connecting.

On first use this provisions a **billable** Debian 12 e2-small VM with a 20 GB balanced disk, no attached service account and no published container ports. It loads the Linux amd64 image built from committed HEAD via SSH. Provisioning and image installation can finish even if a credential is missing. In that case the command exits with an error and leaves the worker stopped on a new VM or unchanged on an existing VM.

Set `OPENAI_API_KEY`, `TEAPAW_API_KEY`, `PREDICTOR_CLUBS_JSON` and `PREDICTOR_SERVICE_TOKEN` in the environment or gitignored `apps/predictor/.env` with permissions 0600. Use a single line per value. The script targets `https://0x1.club` and submits a deliberately expired probe for the last configured club. It expects `STALE_SOURCE` before replacing the running container. This checks authentication and one roster entry without a market read or a prediction log. It catches a web service still set to the pilot roster. It does not prove every entry agrees.

For an existing VM, `bash apps/predictor/deploy.sh --update-teapaw-key` sends only the new key over SSH and reuses the existing roster, web credential and OpenAI key locally on the VM. Set `PREDICTOR_ENV_FILE` to an absolute file path when deploying from an isolated checkout. Only the fixed TeaPaw origin receives its bearer header. The preflight also requires a valid JSON timeline with an attributed post before stopping the old worker. It never sends that post for research.

The worker persists checkpoints in the Docker volume `prediction-club-predictor_state` on the VM boot disk. Preserve the volume across updates. On a fresh volume, the first scan initializes cursors. Inspect the next scans for `predictor.source_error` and `predictor.recovery_error`, and look for a `predictor.submission` event with `kind` equal to `logged` once a match qualifies. A healthy heartbeat alone cannot verify upstream access.

```sh
zone="$(gcloud compute instances list --project=prediction-club --filter='name=predictor-qro' --format='value(zone.basename())')"
gcloud compute ssh predictor-qro --project=prediction-club --zone="$zone" \
  --command='sudo docker logs --since 15m prediction-predictor'
```

### Measure a 48-hour window

Run `python3 -B apps/predictor/benchmark_test.py` to test the report. Feed chronological worker JSON logs without Docker timestamps to the [report script](../apps/predictor/benchmark.py). Set `START` to the UTC timestamp of the first `predictor.started` event with source `teapaw-json` and `PILOTS` to the comma-separated numeric X author IDs. Keep raw logs on the VM. The script performs no network calls or trades.

```sh
sudo docker logs --since "$START" prediction-predictor 2>&1 |
  python3 -B benchmark.py --start "$START" --hours 48 --pilots "$PILOTS"
```

For unattended collection, install only `benchmark.py` and [`benchmark-vm.sh`](../apps/predictor/benchmark-vm.sh) in a separate root-only directory on the VM. From that directory run `sudo systemd-run --unit=predictor-json-48h --collect /bin/bash "$PWD/benchmark-vm.sh" "$START" "$PILOTS"`. The unit replaces `summary.json` atomically every 15 minutes and stops at the end. It leaves polling and trading alone. A reboot stops the transient unit. Reuse the original start time if restarting. Replacing the container can remove logs, so keep it running throughout the benchmark.

The end is exclusive. The report flags partial windows and log gaps, separates first-page success from unresolved gaps, and measures request intervals between successive successful polls of the same tier. Post age measures time to ingestion for newly observed authored text, including posts filtered before research. The in-window subset excludes earlier posts recovered after downtime. These samples cannot measure posts the provider never returned. Session costs are the amounts reported by the Agents API, excluding any Search Pass or infrastructure bill.

## Processing and recovery

1. **Ingest.** Record activation time without backfilling earlier posts. On each five-minute scan read at most 30 scheduled accounts from [`GET /api/users/{username}/with_replies`](https://www.teapaw.org/api/). Enforce at least eight seconds between requests. Verify the exact author ID and handle, skip reposts, separate quotes and use post IDs for millisecond timestamps. Revisit visible posts to recover late arrivals. Queue new posts and their deduplication IDs together. The old public RSS and HTML readers are retained for offline comparisons only.
   - When the page does not reach the last observed timeline or the age cutoff, persist the continuation separately. After scheduled reads, serve up to three previously waiting accounts, oldest first, one page per account per scan. Finish at overlap, the age boundary or an explicit terminal page. Only then advance the complete window. An invalid cursor waits for a new head. Each twelve pages of unresolved history incurs a six-hour rest. Gaps can expire at the 24-hour eligibility cutoff.
   - Profile-specific errors back off per author. A 429 or maintenance response pauses the JSON reader for at least 15 minutes. An authentication failure or a challenge pauses it for at least one hour. Honor longer Retry-After values. The JSON deadline survives restarts separately from the retired RSS hold. The worker continues queued processing during a pause.
2. **Research.** Sol receives the post, author, UTC time, quoted context when available and guidance. It can search live Polymarket contracts repeatedly and inspect their resolution rules. It can abstain. A proposal needs a verified search result and rule read for that specific post. Clubs sharing a source and guidance share the research.
3. **Validate.** Astra gets the evidence, exact contract, proposed side and hypothesis in a separate session without tools. The worker rejects invalid outputs and applies each club's matching policy. Multiple independent calls from one post go into different validation batches.
4. **Deduplicate.** Track a club's selected condition through its scheduled end. Log repeats and contradictory calls. When Gamma provides an event ID, collapse competing contracts from the same post and event. These checks cannot identify every paraphrase or group equivalent contracts across unrelated events.
5. **Submit.** Save the exact request before delivery. Before sending a proposal to web, read the exact post via the public FxTwitter status endpoint and require the post ID, handle and numeric user ID to match. A mismatch or repost is skipped. An unavailable verifier delays delivery. Retry transient failures with backoff up to one hour. Stale sources expire after 24 hours, including after downtime. A removed club or an expired market is skipped.

Ingestion and research run independently in one process. The last completed source cursor stays separate from the pending ingestion cursor while research or submissions are outstanding. A slow research session cannot stall scheduled reads. A fresh Gamma cache is created for each research poll.

The worker runs up to four concurrent sessions in each of four waves per poll. Each Sol batch contains up to 20 inputs. Each Astra batch contains up to 18 proposals. Each session requests a 75-cent spend limit. The limits apply per session and poll. Costs vary with posting volume, tools and model usage.

The checkpoint contains public source text, pending sessions, tool responses, deduplication keys and outstanding submissions. Restrict access to the state directory. Session IDs and tool responses allow a restart to resume interrupted work. If the session creation response is lost, `SESSION_UNCONFIRMED` records the run ID for investigation and the service skips the batch to avoid starting a second paid session. Inspect `predictor.agent_error` for such failures. The heartbeat records completed polls, including polls with upstream errors.

Inspect JSON lines in the worker and web logs.

| Event | Meaning |
| --- | --- |
| `predictor.scan`, `predictor.source_error`, `predictor.recovery_error` | Due accounts, reads, filtered inputs, incomplete reads and gap recovery |
| `predictor.agent_session`, `predictor.agent_tool`, `predictor.agent_usage` | Model session, tool counts, usage and reported spend when available |
| `predictor.no_match`, `predictor.review`, `predictor.policy_skip` | Research abstention, review reasons and club filtering |
| `predictor.proposal`, `predictor.submission` | Candidate details and delivery result |
| `predictor.prediction` | Accepted submission in web logs, including attribution, source URL, market question, deadline, outcome and rationale |

## Submission contract

Send one JSON object per `POST /api/internal/predictions` with `Content-Type: application/json` and `Authorization: Bearer <predictor-service-token>`. Only Predictor holds the submission credential on the caller side. Neither agent sees it. The existing [member route](../apps/web/src/app/api/clubs/%5Bslug%5D/predictions/route.ts) retains its normal session authentication.

The following example illustrates the format. A real submission must reference an allowed author, a recent post and a currently eligible contract with a matching digest.

```json
{
  "clubSlug": "example-tech",
  "source": {
    "postId": "1234567890123456789",
    "authorId": "12345678",
    "handle": "exampleauthor",
    "postedAt": "2026-12-20T18:00:00Z"
  },
  "marketId": "987654",
  "outcome": "Yes",
  "rulesDigest": "2bb2b8847e04f5840e91cda758340a46f526bdf1113e0838d45ab02462f457f7",
  "forecast": "The device will ship before January 1.",
  "matchKind": "direct",
  "rationale": "The post names the device and the same shipping deadline as the contract."
}
```

All fields are required. The body limit is 16 KiB. Unknown fields, including stake, administrator, token, wallet and member overrides, are rejected. Web checks the source ID, handle, timestamp and matching policy. It trusts Predictor for the actual X evidence. It independently reads Gamma to verify a two-outcome CTF market listed by post time and still open today. The rules digest covers question, resolution text, deadline, ordered outcomes and condition ID. It ignores moving prices.

A successful response is HTTP 200.

```json
{
  "success": true,
  "data": { "predictionId": "predictor:example-tech:1234567890123456789:987654", "status": "LOGGED" }
}
```

The ID combines club slug, post ID and market ID. Deduplicate logs by this ID when scoring the pilot. A lost response can produce duplicate log lines. The request format and `LOGGED` response stay the same with funding intake enabled. This receipt confirms delivery to web. It grants no funding or trading permission and creates no round, member allocation or ledger commitment.

| HTTP | Meaning |
| --- | --- |
| 400 | Invalid schema, body size or content type |
| 401, 403 | Invalid credential or unauthorized club or source |
| 409 | Market terms changed after research, or an existing funding request has the same ID with a different club or payload |
| 422 | Ineligible market, outcome, timing or club matching policy, including expiry during intake |
| 503 | Missing or invalid service configuration, failed market refresh or unavailable intake storage |

Errors follow the existing web envelope, for example `{"success":false,"error":{"code":"RULES_CHANGED","message":"The market terms have changed. Revalidate the match."}}`.

## Optional auto-funding

Follow the [treasury runbook](../apps/web/src/scripts/agents/README.md#fund-agent-treasuries) for enrollment, limits, execution, revocation and recovery. The database owner must apply [20261231013000_treasury_funding](../packages/db/prisma/migrations/20261231013000_treasury_funding/migration.sql) before enabling intake. The worker also requires [20261218024500_confirmed_order_accounting](../packages/db/prisma/migrations/20261218024500_confirmed_order_accounting/migration.sql) for the pending transfer checkpoint. Regenerate the Prisma client after applying the migrations.

**Intake.** With `PREDICTOR_CLUBS_JSON='{"roster":"x-accounts"}'` and `PREDICTOR_FUNDING_QUEUE_ENABLED=true` on web, [intake](../apps/web/src/lib/prediction-funding-intake.ts) records a `PredictionFundingRequest` only after the usual authorization, freshness and market checks. The request stores the validated submission, the club ID from the database binding and the earlier of the market deadline or 24 hours after the source post. Exact retries keep the original record, expiry and processing state. A storage outage returns HTTP 503 so Predictor retries the same submission. Static rosters remain log-only.

**Execution.** Run `yarn agent:fund --auto` for one dry run over queued requests. **`yarn agent:fund --auto --execute` can move real pUSD** in a single pass. Neither command starts a timer. Manual funding uses a separate approval scope. Use `yarn agent:fund --reconcile` to check an outstanding transaction without the signing key. Turning off web intake stops new requests but leaves existing ones in the queue. Disable the treasury policy to stop new transfers.

Auto-funding starts disabled with an empty allowlist. A club must pass **both** checks before it can receive a top-up.

1. **We created it.** Verify the original club ID and `createdByUserId` against our reviewed creation records. Missing or conflicting evidence blocks enrollment.
2. **We designated it for funding.** An operator approves the exact production club ID, creator ID, agent user ID and agent Safe in the base policy, or explicitly enables [first-match provisioning](#first-match-provisioning) for the reviewed creation batch. In either case the worker checks a separate operator-controlled file and records the approval source and time. Predictor, web requests and club admins cannot grant this permission. Adding a club to the X roster, assigning the agent as admin or enabling a trading strategy grants no funding rights.

The funding worker must never create a club by slug or enroll a replacement wallet. Provision and verify the agent's wallet separately before approving the destination. Only the approved agent wallet can receive treasury funds. Ordinary members are excluded.

Before signing each transfer, including queued retries, the worker must recheck the current allowlist, creator, active agent admin membership, wallet identity and on-chain ownership. A missing policy, revocation, changed destination or ownership mismatch stops new transfers. Resolve the destination and amount inside the worker. Keep the treasury key out of Predictor and web.

Require a fresh, eligible prediction and fund only its shortfall after existing commitments and withdrawals. Reserve per-club and global spending limits atomically, including outstanding transfers. Deduplicate by prediction ID and reconcile a pending transfer by hash before considering another payment. A global stop must block new transfers while allowing reconciliation. Funding approval alone grants no permission to trade.

Before activation, test denial for an undesignated first-party club, a third-party club with the agent as admin, a reused slug, a changed Safe, a member wallet and a revoked queued request. Test concurrent duplicates and budget exhaustion. Verify an approved case in dry run without signing or moving funds.

## First-match provisioning

**Wallet creation is off by default.** Keep it off until the service has a dedicated Turnkey identity and explicit approval to execute. In preview, `prediction-first-match.timer` scans the existing funding queue every three minutes without signing credentials. When enabled for execution it starts at most one new wallet per pass. **An accepted prediction is a validated, unprocessed web request.** A candidate match in Predictor logs alone cannot trigger provisioning. The service requires no new database table or migration.

1. [Check eligibility](../apps/web/src/scripts/agents/first-match-plan.ts). Both the X post and the request must be at or after the operator's UTC cutoff. The request must still be live. The club must be public and match the original ID, creation time, creator, slug and X accounts in the 986-club batch. The source must match an active or dormant author of that club. The designated agent must be an active admin with no existing wallet there. Scheduled strategies are excluded.
2. [Create and verify the agent wallet](../apps/web/src/scripts/agents/first-match-wallet.ts). The service uses the pinned Turnkey sub-organization and the [same wallet controller](../apps/web/src/controllers/ClubWalletController.ts) as manual setup. It may share Polymarket Builder relay credentials with Chainworker. Each wallet still receives its own trading credentials. At a finalized Polygon block it checks sole ownership, threshold and trading approvals. It checks the delegated user, wallet policy and Polymarket API access before publishing the verified destination in `trading/first-match.json`. Creation stops at 99 agent club wallets, reserving space for the default wallet. The provider may run out of capacity earlier.
3. **Process the same request.** The next funding and reservation passes independently recheck the wallet, author, market, expiry and [spending limits](#activation-and-limits). The activation cutoff allows the triggering prediction to qualify even though the wallet was created later. If the prediction expires during setup, the verified wallet can serve a later request. No stale prediction is replayed.

The base roster keeps its 22 approvals. Up to 964 additional verified destinations share the **same** per-club, daily and monthly limits. Funding records `approvedBy=first-match` with the operator's activation time. For groups such as All-In, funding, reservation and Chainworker require the exact author ID and handle of the source post. A different active host cannot substitute for a disabled author.

See the [host runbook](../apps/web/src/scripts/agents/treasury/README.md#first-match-provisioning) for opt-in, recovery, revocation and rollback. Stopping provisioning leaves existing approvals active.

## Predictor trading pilot

Only the club wallet of `predictionclubagent@gmail.com` participates. A member joining, funding a wallet or enabling a strategy cannot enroll the member in this pilot. The trading service has no tap credential. It checks processed funding requests every five minutes. A transfer receipt must be confirmed if a transfer was reserved. An already-funded Safe needs no transfer.

### Activation and limits

1. Verify the agent admin, original creator, X account, Turnkey owner, sole-owner Safe, token allowances, position approvals, API credentials and order eligibility. Confirm the funding and trading policies refer to exactly the same pilot destinations. Preserve the independent permissions for existing scheduled strategies.
2. Start the [guarded executor](../apps/chainworker/src/controllers/scheduled-order.ts) first, with trading disabled. It must call `orderScope` before signing and again under the locked order claim. The deployment script checks for its claim module and tests the guard before replacing the container.
3. Mount only the root-managed `/etc/prediction-treasury/trading` directory at `/trading:ro` in Chainworker and the reservation runner. Set `PREDICTOR_TRADING_POLICY_FILE=/trading/policy.json` in both. Keep the treasury key, runner environment and funding files outside this directory. The [policy schema](../apps/chainworker/src/controllers/predictor-policy.ts) requires `enabled: true`, a UTC `enabledAt` and up to 22 unique base club records. The same reader merges verified additions from the adjacent optional `first-match.json` file. Each record pins club, creator, slug, agent user, wallet, Safe, owner, X author ID and handle. Use a single agent user. Operator files use mode 0640 with a read-only service group. Replace the file atomically.
4. Give the [reservation job](../apps/web/src/scripts/agents/trade-predictor.ts) read-only funding policy and origin mounts plus the keyless database and Polygon environment. From `apps/web`, run `node --import tsx src/scripts/agents/trade-predictor.ts --dry-run` and check the club count, UTC cutoff and failures. Only after approval, use `--execute` to create real reservations. Never load the web environment or the tap key. Both the X post and the web request must be at or after activation. When adding clubs, preserve the original activation time and existing approvals. For manually approved destinations use a fresh UTC approval time. Automatically provisioned clubs use the first-match activation cutoff. Both funding and reservation require the post and web receipt to be at least that recent. Older requests expire unprocessed.
5. [Reservation](../apps/web/src/scripts/agents/predictor-trading.ts) serializes with funding. It verifies the live market, available balance and source before creating a single-member round and ledger hold in one transaction. The round ID equals the funding request ID. The [order guard](../apps/chainworker/src/controllers/predictor-order.ts) verifies that exact reservation, source, wallet, receipt and expiry before releasing an order. Only supported CTF v1 buys qualify.

Funding and trading **each** have an independent 20 pUSD UTC daily and 300 pUSD calendar-month ceiling. A top-up covers only the shortfall up to 1.10 pUSD once per club per UTC day. Each club can reserve one trade per UTC day. Each attempt consumes the full 1.10 pUSD allowance, including a 1 pUSD fill-or-kill buy and at most 0.10 in fees. A cancellation, smaller fill cost, payout or change of roster never restores daily or monthly trading capacity. The two limits count transfers and commitments separately. A transfer moves collateral into a Safe and does not itself buy a position.

### Operation on chainworker-qro

- `prediction-treasury.timer` funds eligible requests. Only its oneshot service loads the host-encrypted systemd credential. It passes the key to the isolated funding container on stdin through a [credential adapter](../apps/web/src/scripts/agents/treasury/credential.cjs). This adapter requires exactly 22 automatic base approvals, no manual approvals and the expected sender for every destination, including all first-match additions. Keep the key out of Docker configuration, image layers, journals, shared environment files and Git. A compromise of host root or the Docker daemon still puts this credential at risk.
- `prediction-pilot-trading.timer` runs the keyless reservation service. Check both with `systemctl list-timers --all prediction-treasury.timer prediction-pilot-trading.timer` and `journalctl -u prediction-treasury.service -u prediction-pilot-trading.service`. A reservation is not a fill. Check the member order status and execution receipt separately.
- `prediction-first-match.timer` controls new provisioning. Check `journalctl -u prediction-first-match.service` and the protected state under `/var/lib/prediction-first-match/`. Stop the timer before changing the roster. An interrupted creation requires manual reconciliation.
- First-match requires the integrated image for funding, reservation and provisioning, with compatible policy and order guards in Chainworker. Follow the [treasury service runbook](../apps/web/src/scripts/agents/treasury/README.md) to choose a pinned image or preview a rebuild without enabling execution. Keep the guarded executor active until every pending Predictor order has been reconciled.
- **Stop new trading** by atomically replacing `trading/policy.json` with `{"enabled":false}` and running `sudo systemctl disable --now prediction-pilot-trading.timer`. Keep the policy directory mounted and inspect any pending reservations. This blocks future authorizations. It cannot recall a previously submitted order. Leave Chainworker running for reconciliation and settlement.
- **Stop new transfers separately** by disabling the funding policy and stopping `prediction-treasury.timer`. Reconcile any signed payment by its existing transaction hash before retrying. Never delete the reservation or replay an earlier X post to test a deployment.

## Follow-up

- [ ] Review logged matches against source posts. Measure distinct seven-day resolutions per club, false positives, latency and cost per accepted match.
- [ ] Automatically approve membership requests for public fan clubs. Preserve explicit trading consent. Keep [manual review](../apps/web/src/controllers/ApplicationController.ts#L132) until then. Prevent members who are still setting up or funding their wallets from blocking the entire club.
