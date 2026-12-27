# Predictor

**Log-only implementation.** Predictor follows X accounts, uses the OpenAI Agents API to match forecasts to Polymarket and submits approved interpretations to the web application. Web validates each submission and writes a structured log. The endpoint has no database, wallet or trading calls. Enabling web orders or running Chainworker in full mode cannot turn these submissions into trades.

```text
X timelines → Predictor → POST /api/internal/predictions → web log
                  ↕                    ↑
         Sol and Astra        Fresh Polymarket rules
                  ↕
         Polymarket search
```

[Predictor entry point](../apps/predictor/src/index.ts) · [Web route](../apps/web/src/app/api/internal/predictions/route.ts) · [Shared request and market checks](../packages/shared/src/predictions.ts) · [Offline integration test](../tests/predictor/log-only.test.cjs)

## Run and inspect

Use Node 22 and Yarn from the repository root. Run `yarn test:predictor` for the offline suite. It uses simulated upstream services and passes an actual submission through the web route, including a check with the web order flag enabled. No X, OpenAI or wallet credentials are needed for tests.

To run against live sources, provide the settings below through the two services' environments. Keep secrets out of source control and shell history. Live polling can incur X and OpenAI charges. Use a dedicated OpenAI project and monitor usage.

| Variable | Where | Value |
| --- | --- | --- |
| `PREDICTOR_CLUBS_JSON` | Web and Predictor | The same JSON roster. Use a single line for environment files. |
| `PREDICTOR_SERVICE_TOKEN` | Predictor | Dedicated secret, 32 to 512 visible ASCII characters without spaces. Use 32 random bytes encoded as hex. |
| `PREDICTOR_SERVICE_TOKEN_SHA256` | Web | SHA-256 of the exact bearer token as a UTF-8 string, encoded as 64 hex characters. Keep the original token out of web configuration. |
| `PREDICTOR_WEB_ORIGIN` | Predictor | HTTPS origin of web, without a path. HTTP is allowed for loopback development. |
| `X_BEARER_TOKEN` | Predictor | X API access to user timelines. |
| `OPENAI_API_KEY` | Predictor | Agents API access to GPT-6.2 Sol and GPT-6.3 Astra. |
| `PREDICTOR_STATE_DIR` | Predictor | Defaults to `.cache/predictor` under the working directory. Compose mounts a persistent volume at `/var/lib/predictor`. |

[The example roster](../apps/predictor/clubs.example.json) defines an Elon Musk club and an All-In club. It is an example, with no automatic enrollment or club creation. A slug can be evaluated before a corresponding database club exists. Pin each author by numeric X user ID and handle. Keep IDs as strings. Use `standard` for direct and grounded inferred matches, or `strict` for Astra's direct matches only. Optional `guidance` gives both agents club-specific context. Web independently checks the roster and matching policy.

To use the example, export the roster in both environments and supply the secrets separately. Start web with the internal route available before starting Predictor.

```sh
export PREDICTOR_CLUBS_JSON="$(node -p "JSON.stringify(require('./apps/predictor/clubs.example.json'))")"
```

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

### GCP deployment

Run `bash apps/predictor/deploy.sh` from the repository root with Node 22.12+, Docker Buildx and a signed-in Google Cloud CLI. The script reads the live zone and subnet of `chainworker-qro` in `prediction-club`. It targets only `predictor-qro` and checks its service label, SSH policy and service account before connecting.

On first use this provisions a **billable** Debian 12 e2-small VM with a 20 GB balanced disk, no attached service account and no published container ports. It loads the Linux amd64 image built from committed HEAD via SSH. Provisioning and image installation can finish even if a credential is missing. In that case the command exits with an error and leaves the worker stopped on a new VM or unchanged on an existing VM.

Set `X_BEARER_TOKEN`, `OPENAI_API_KEY`, `PREDICTOR_CLUBS_JSON` and `PREDICTOR_SERVICE_TOKEN` in the environment or gitignored `apps/predictor/.env` with permissions 0600. Use a single line per value. The script targets `https://0x1.club` and checks authentication with an empty JSON object. It expects a validation error before attempting to replace an existing container. This check does not verify the roster. Keep the roster identical on both services.

The worker persists checkpoints in the Docker volume `prediction-club-predictor_state` on the VM boot disk. Preserve the volume across updates. On a fresh volume, the first scan initializes cursors. Inspect the next scan five minutes later for `predictor.source_error`, and look for a `predictor.submission` event with `kind` equal to `logged` once a match qualifies. A healthy heartbeat alone cannot verify upstream access.

```sh
zone="$(gcloud compute instances list --project=prediction-club --filter='name=predictor-qro' --format='value(zone.basename())')"
gcloud compute ssh predictor-qro --project=prediction-club --zone="$zone" \
  --command='sudo docker logs --since 15m prediction-predictor'
```

## Processing and recovery

1. **Ingest.** On first startup, record each account's activation time. Every five minutes, fetch complete X timeline pages through 15 seconds before the scan, with a one-minute overlap. Skip reposts and previously seen post IDs. A failed page keeps that account's cursor in place while others progress. A poll with no new posts or pending work makes no model calls.
2. **Research.** Sol receives the post, author, UTC time, quoted context when available and guidance. It can search live Polymarket contracts repeatedly and inspect their resolution rules. It can abstain. A proposal needs a verified search result and rule read for that specific post. Clubs sharing a source and guidance share the research.
3. **Validate.** Astra gets the evidence, exact contract, proposed side and hypothesis in a separate session without tools. The worker rejects invalid outputs and applies each club's matching policy. Multiple independent calls from one post go into different validation batches.
4. **Deduplicate.** Track a club's selected condition through its scheduled end. Log repeats and contradictory calls. When Gamma provides an event ID, collapse competing contracts from the same post and event. These checks cannot identify every paraphrase or group equivalent contracts across unrelated events.
5. **Submit.** Save the exact request before delivery. Retry transient failures with backoff up to one hour. Freeze the source cursor until the batch and its submissions have a disposition. Stale sources expire after 24 hours, including after downtime. A removed club or an expired market is skipped.

The worker runs up to four concurrent sessions in each of four waves per poll. Each Sol batch contains up to 20 inputs. Each Astra batch contains up to 18 proposals. Each session requests a 75-cent spend limit. The limits apply per session and poll. Costs vary with posting volume, tools and model usage.

The checkpoint contains public source text, pending sessions, tool responses, deduplication keys and outstanding submissions. Restrict access to the state directory. Session IDs and tool responses allow a restart to resume interrupted work. If the session creation response is lost, `SESSION_UNCONFIRMED` records the run ID for investigation and the service skips the batch to avoid starting a second paid session. Inspect `predictor.agent_error` for such failures. The heartbeat records completed polls, including polls with upstream errors.

Inspect JSON lines in the worker and web logs.

| Event | Meaning |
| --- | --- |
| `predictor.scan`, `predictor.source_error` | Source activity and incomplete reads |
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

The ID combines club slug, post ID and market ID. Deduplicate logs by this ID when scoring the pilot. A lost response can produce duplicate log lines. No round, member allocation or ledger commitment is created.

| HTTP | Meaning |
| --- | --- |
| 400 | Invalid schema, body size or content type |
| 401, 403 | Invalid credential or unauthorized club or source |
| 409 | Market terms changed after research |
| 422 | Ineligible market, outcome, timing or club matching policy |
| 503 | Missing or invalid service configuration or failed market refresh |

Errors follow the existing web envelope, for example `{"success":false,"error":{"code":"RULES_CHANGED","message":"The market terms have changed. Revalidate the match."}}`.

## Before live trading

The intended fan-club administrator is [the existing agent account](../apps/web/src/scripts/agents/shared.ts#L18), `predictionclubagent@gmail.com`. This release neither provisions that account nor acts on its behalf.

- [ ] Review logged matches against source posts. Measure distinct seven-day resolutions per club, false positives, latency and cost per accepted match.
- [ ] Automatically approve membership requests for public fan clubs. Preserve explicit trading consent. Keep [manual review](../apps/web/src/controllers/ApplicationController.ts#L132) until then. Prevent members who are still setting up or funding their wallets from blocking the entire club.
- [ ] Before any funded release, enforce active administrator status, server-controlled stakes and limits, fresh market eligibility and durable duplicate protection under the club lock. Reuse the [existing creation transaction](../apps/web/src/controllers/PredictionRoundController.ts#L47) for the pending round, allocations and pUSD reservations. [Chainworker](../apps/chainworker/src/poll.ts#L108) would then fulfill eligible rounds. This requires a separate implementation and explicit activation.
