# Predictor treasury and reservation services

These are templates for the isolated worker VM. Committing, building or copying them does not start a timer. The default service commands preview one pass without signing or creating a reservation. Funding and trading have independent authorizations. Keep the existing [limits and revocation controls](../../../../../../docs/prediction-service.md#predictor-trading-pilot) in force.

## Reproduce the December pilot

The December treasury image was built from `1172602656888a42fc3c4e3e7a278a49fb121396`. At that point, funding used the image directly. Reservations used that image and five read-only files from `5fdb82790def50538760b687bdbbb16cd3285826` in overlay mode. Use these revisions only to reconstruct the original inputs. The integrated build includes the reservation code and defaults to image mode. Use matching historical launchers and credential adapters when reproducing an old image. First-match requires the integrated build.

## Prepare a host

1. Build from the repository root with `docker build --platform linux/amd64 -f apps/web/src/scripts/agents/treasury/worker.Dockerfile -t prediction-treasury:review .`. Verify the build and record the full local ID from `docker image inspect --format '{{.Id}}' prediction-treasury:review`. Both launchers require a pinned `sha256:` ID and refuse to pull a replacement.
2. Keep the host's `prediction-treasury` user and group unprivileged. Under `/etc/prediction-treasury`, install both `run-*.sh` scripts as root with mode 0700 and `container.sh` with mode 0600. Mount helpers `credential.cjs` and `queue-health.cjs` must be root-owned and readable by the service group (0640). Keep all parent directories protected against edits by the runner. The host launches Docker as root. Inside Docker the process uses the service UID and GID.
3. Supply a root-only, keyless `runner.env` with `DATABASE_URL`, `POLYGON_RPC_URL` and the two [funding policy paths](../README.md#fund-agent-treasuries) under `/policy`. Place the operator-reviewed files under the host’s `policy/` directory. Reservations also mount `trading/` read-only and read `/trading/policy.json`. Funding gets a read-only `trading/` mount only with the [first-match opt-in](#first-match-provisioning). Keep credentials, operator files and state outside Git.
4. Install each reviewed service and timer under `/etc/systemd/system/`. Give each service a local drop-in with `[Service]` and `Environment=PILOT_IMAGE=sha256:<reviewed image ID without prefix>`. The default `PILOT_SOURCE=image` uses the code in the rebuilt image. When using the December image with the 22-club roster, set `Environment=PILOT_SOURCE=overlay` on both services. Verify all five files listed in [run-trading.sh](run-trading.sh) under the root-managed `/opt/prediction-pilot-16-v1/` tree. Funding uses only the updated `agent-funding.ts` from this set to exclude posts and requests that predate approval. The source paths must match the reviewed release.
5. Stage changes away from an active timer. Never run a second writer. Before a first activation, reload the units and check a single preview of each service without enabling the timers. The funding preflight reports aggregate queue counts. Verify the destinations, trading cutoff, approvals and failures before enabling either job.

## Base roster

Keep the 22 existing identities and approval times in the base files. Additional fan clubs go in a separate file after verification. Do not change the base count, replay old requests or reset budget counters.

Before changing the policy readers, verify no pending transaction or order needs recovery. Load the updated policy reader in Chainworker before replacing the trading roster. Install the matching funding adapter and image between runs, with the timers paused, then verify both services in preview. Keep a protected copy of the old files for rollback. Resume only one instance of each existing timer and verify the next cycle.

## Explicit opt-in

**The following local overrides can move real funds or create real orders.** Only install the override for the approved operation alongside its image pin. Retain the original `ExecStartPre` queue check. To authorize automatic funding for the 22-club pilot, the funding unit alone receives this additional drop-in.

```ini
[Service]
LoadCredentialEncrypted=tap:/etc/prediction-treasury/tap.cred
ExecStart=
ExecStart=/etc/prediction-treasury/run-funding.sh --execute
```

The host-encrypted credential is passed on stdin to the funding adapter. The adapter requires exactly 22 automatic base destinations, no manual approvals and the expected sender on every base and first-match entry. Never place a tap key in Docker configuration, a shared environment file or the reservation service.

Only the separately authorized reservation unit receives the following override.

```ini
[Service]
ExecStart=
ExecStart=/etc/prediction-treasury/run-trading.sh --execute
```

After reviewing the resulting units, reload systemd and enable only the authorized timers. A timer can fire immediately on activation and repeats five minutes after its last job completes. A reservation still needs Chainworker execution. Monitor the service results and verified receipts. To revert to previews, follow the [pause and reconciliation steps](../../../../../../docs/prediction-service.md#operation-on-chainworker-qro), remove the execution overrides and reload systemd. Keep the image pins in place and preserve all pending receipts.

## First-match provisioning

**Keep this service in preview until a dedicated Turnkey key is available and live activation is authorized.** The default `first-match.py` command scans without signing credentials. A preview cannot create a wallet, authorize a destination, transfer pUSD or reserve a trade. The existing funding and reservation services continue independently.

### Prepare and preview

1. Install [first-match.py](first-match.py) as root with mode 0700 at `/etc/prediction-treasury/first-match.py`. Install the [service](prediction-first-match.service) and [timer](prediction-first-match.timer) under `/etc/systemd/system/`. Use the integrated image for all three jobs. Update Chainworker's [policy reader](../../../../../chainworker/src/controllers/predictor-policy.ts) and [order guard](../../../../../chainworker/src/controllers/predictor-order.ts) before making any additions. All readers need the same read-only `/trading` directory. Only the host provisioning process publishes additions.
2. In the root-only `/etc/prediction-treasury/first-match.env` file set `PILOT_IMAGE=sha256:<64 lowercase hex digits>` and `FIRST_MATCH_AGENT_HASH=<64 lowercase hex digits>` on separate lines. The second value is the SHA-256 hex digest of `[userId, turnkeySubOrgId, turnkeyEndUserId].join('|')` encoded as UTF-8 without a trailing newline. Verify all three IDs independently for `predictionclubagent@gmail.com`. The worker checks `NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED=true` in the keyless `runner.env`. Keep all tap, Turnkey and builder credentials out of that file.
3. Place the reviewed creation manifest at `/etc/prediction-treasury/review/manifest.json`, readable by the service group. The launcher mounts it at `/manifest.json` inside the container. It must agree with `/policy/origins.json`, the fixed X roster, the sender and all 986 original clubs. The [eligibility checks](../first-match-plan.ts) compare the current public club, creator, creation time, active agent admin and exact author bindings. Only unprocessed, unexpired requests with both post and receipt at or after the cutoff can start a new setup.
4. For an initial preview create `/etc/prediction-treasury/trading/first-match.json` with the shape below. Substitute the reviewed agent user ID and a valid UTC time no later than now. Use a root-owned regular file, mode 0640, readable by the worker group. Use atomic replacement in the same directory. Never overwrite existing club entries to perform a preview.

```json
{
  "enabledAt": "<UTC timestamp ending in Z>",
  "agentUserId": "<verified agent user ID>",
  "clubs": []
}
```

After `systemctl daemon-reload`, run `systemctl start prediction-first-match.service` with the default command and inspect `journalctl -u prediction-first-match.service`. On a fresh install confirm `execute=False`, `active=22`, the candidate count and remaining capacity. A preview only reports these counts. The [runner](../first-match.ts) leaves existing agent wallets alone. It stops new creation at 99 agent club wallets to leave room for the default wallet. Turnkey may have less space if other wallets exist in the same sub-organization.

### Live activation

**These changes authorize persistent wallet setup and additional destinations for the live funding and trading workers.** Use a dedicated non-root Turnkey user in the agent sub-organization. Never give this job Chainworker’s Turnkey key or the tap credential.

Manual initialization and first-match creation both call [ClubWalletController.ensureClubWallet](../../../controllers/ClubWalletController.ts). The controller persists the wallet, deploys the Safe, batches approvals and derives wallet-specific CLOB credentials. The manual route may resume an existing wallet. Automatic creation requires a new wallet, a pinned agent identity and a durable claim before that call. Only the verified result can enter the trading policy.

- The Builder API key, secret and passphrase can be shared with Chainworker for relayer access. Rotate the encrypted copy whenever that set changes. A relayer outage or exhausted quota can affect setup and redemptions together.
- Bind Turnkey grants to the dedicated API credential. Only wallet creation and single prehashed setup signatures are needed beyond read access. Exclude existing wallet IDs and imported or exported wallets. Deny other activities, including changes to the service user’s own credentials. Verify the saved policies and service identity before enabling the timer.
- Turnkey cannot inspect the purpose or amount of a prehashed signature. A policy that excludes existing wallet IDs still covers later wallets in this sub-organization. The application enforces the original club roster and spending limits. Review the scope before adding unrelated wallets. On compromise, disable the timer and revoke the dedicated key immediately. Stopping the timer alone cannot prevent direct use of a leaked key.

1. Store the dedicated provisioning JSON as a host-encrypted systemd credential at `/etc/prediction-treasury/provisioning.cred`. Its exact keys are `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`, `TURNKEY_API_BASE_URL`, `POLYMARKET_RELAYER_URL`, `POLY_BUILDER_API_KEY`, `POLY_BUILDER_SECRET` and `POLY_BUILDER_PASSPHRASE`. The service selects the verified agent sub-organization. Keep the plaintext out of Git, unit files, command arguments, Docker configuration and logs.
2. Set `Environment=PILOT_FIRST_MATCH=true` on **funding** with `PILOT_SOURCE=image`. This mounts `/trading` read-only for queue checks, previews and execution. Funding reads only `first-match.json` from there. Its own policy and reviewed origins remain mandatory. The reservation runner and Chainworker read that file alongside `/trading/policy.json`. Missing additions grant nothing. Invalid or unsafe files fail closed.
3. With the provisioning timer stopped, replace the initial empty file's preview timestamp with the actual activation time in UTC. Keep that time fixed after activation so a club's triggering prediction can still qualify. Install the following provisioning override. Only the host launcher needs write access to the trading directory. Container mounts remain read-only.

```ini
[Service]
LoadCredentialEncrypted=provisioning:/etc/prediction-treasury/provisioning.cred
ReadWritePaths=/etc/prediction-treasury/trading
ExecStart=
ExecStart=/etc/prediction-treasury/first-match.py --execute
```

After reviewing the units, reload systemd and start `prediction-first-match.timer`. Its first pass can run immediately. Each pass starts at most one new setup and the next pass runs three minutes after completion. [Wallet setup](../first-match-wallet.ts) grants standard persistent approvals for three pUSD spenders and five position operators. Verification checks finalized Polygon ownership, threshold and approvals, delegated identity and Polymarket API access before publishing the wallet and author identities. The file permits at most 964 additional clubs and up to three `extraAuthors` per club. For a group, every worker checks the exact author ID and handle of the source post.

A verified destination joins the existing queue. Only still-eligible requests advance. Funding and trading each retain separate ceilings of 20 pUSD per UTC day and 300 per UTC calendar month across the entire roster. Each club can receive one shortfall top-up of at most 1.10 pUSD and reserve one 1.10 pUSD trade per UTC day. Verify the funding receipt, reservation and exchange result separately.

### Recovery, revocation and rollback

Keep the protected journal under `/var/lib/prediction-first-match/` across upgrades and rollbacks. Each club has a `<clubId>.json` entry. Check `attention` and `verifying` in the execution logs. Never clear it to force a retry.

| State       | Action                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `creating`  | Creation may have reached Turnkey. Inspect the agent sub-organization, club wallet and Safe before manual recovery. Never retry creation blindly. |
| `verifying` | Later execution passes retry verification without a signing key. Wait for finality or investigate the existing wallet and API access.             |
| `activated` | Keep the journal entry even after revocation. It prevents automatic re-enrollment.                                                                |

- **Pause new setups** with `systemctl disable --now prediction-first-match.timer`. Check the oneshot service and let any active attempt finish before editing files. Existing approvals remain effective.
- **Revoke an added club** by stopping the writer and atomically removing only that club from `trading/first-match.json`. Preserve the cutoff, every other entry and the journal. Before restarting, confirm the revoked club has an `activated` record. If a crash left it in `verifying`, keep provisioning stopped until the record is reconciled or the next verification could publish the club again. Check the next funding and reservation previews. Review outstanding orders and reconcile any signed transfer by hash. Revocation cannot recall a submitted transaction or remove on-chain allowances.
- **Roll back to the base roster** by stopping provisioning and removing its execution, credential and write-access override. Preserve protected backups of the policies, journal and release files. Follow the [separate trading and funding stop procedures](../../../../../../docs/prediction-service.md#operation-on-chainworker-qro) and reconcile outstanding work before removing the additions file and funding opt-in. Restore matching reviewed image pins, adapters and base policies with the service timers stopped and execution overrides removed. Keep the guarded executor available for reconciliation and settlement. Reload systemd and verify exactly 22 destinations in both previews before resuming authorized base jobs.
