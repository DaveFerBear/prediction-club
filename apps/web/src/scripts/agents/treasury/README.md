# Predictor treasury and reservation services

These are templates for the isolated worker VM. Committing, building or copying them does not start a timer. The default service commands preview one pass without signing or creating a reservation. Funding and trading have independent authorizations. Keep the existing [limits and revocation controls](../../../../../../docs/prediction-service.md#predictor-trading-pilot) in force.

## Reproduce the December pilot

The deployed treasury image was built from `1172602656888a42fc3c4e3e7a278a49fb121396`. Funding uses the image directly. Reservations use that image and five read-only files from `5fdb82790def50538760b687bdbbb16cd3285826` in overlay mode. Use these revisions only to reconstruct the original inputs. The integrated build includes the reservation code and defaults to image mode. The launchers below keep execution opt-in for either build.

## Prepare a host

1. Build from the repository root with `docker build --platform linux/amd64 -f apps/web/src/scripts/agents/treasury/worker.Dockerfile -t prediction-treasury:review .`. Verify the build and record the full local ID from `docker image inspect --format '{{.Id}}' prediction-treasury:review`. Both launchers require a pinned `sha256:` ID and refuse to pull a replacement.
2. Keep the host's `prediction-treasury` user and group unprivileged. Under `/etc/prediction-treasury`, install both `run-*.sh` scripts as root with mode 0700 and `container.sh` with mode 0600. Mount helpers `credential.cjs` and `queue-health.cjs` must be root-owned and readable by the service group (0640). Keep all parent directories protected against edits by the runner. The host launches Docker as root. Inside Docker the process uses the service UID and GID.
3. Supply a root-only, keyless `runner.env` with `DATABASE_URL`, `POLYGON_RPC_URL` and the two [funding policy paths](../README.md#fund-agent-treasuries) under `/policy`. Place the operator-reviewed files under the host’s `policy/` directory. Only reservations also mount `trading/` and read `/trading/policy.json`. Both mounts are read-only. Keep credentials, operator files and state outside Git.
4. Install each reviewed service and timer under `/etc/systemd/system/`. Give each service a local drop-in with `[Service]` and `Environment=PILOT_IMAGE=sha256:<reviewed image ID without prefix>`. The default `PILOT_SOURCE=image` uses the code in the rebuilt image. When using the December image with the 22-club roster, set `Environment=PILOT_SOURCE=overlay` on both services. Verify all five files listed in [run-trading.sh](run-trading.sh) under the root-managed `/opt/prediction-pilot-16-v1/` tree. Funding uses only the updated `agent-funding.ts` from this set to exclude posts and requests that predate approval. The source paths must match the reviewed release.
5. Stage changes away from an active timer. Never run a second writer. Before a first activation, reload the units and check a single preview of each service without enabling the timers. The funding preflight reports aggregate queue counts. Verify the destinations, trading cutoff, approvals and failures before enabling either job.

## Expanding the roster

Preserve each existing identity and approval timestamp. Verify new destinations against the original club creation records, active agent administrator, X binding, provisioned wallet and finalized Polygon approvals. Use the same new UTC approval time for the added destinations. Exclude earlier posts and earlier requests. Do not replay them or reset any budget counters.

Before activating a larger policy, verify no pending transaction or order needs recovery. Load the updated policy reader in Chainworker before replacing the trading roster. The funding adapter requires the exact destination count. Install it and the corresponding funding policy between runs, with both timers paused, then verify both services in preview. Keep a protected copy of the old files for rollback. Resume only one instance of each existing timer and verify the next cycle.

## Explicit opt-in

**The following local overrides can move real funds or create real orders.** Only install the override for the approved operation alongside its image pin. Retain the original `ExecStartPre` queue check. To authorize automatic funding for the 22-club pilot, the funding unit alone receives this additional drop-in.

```ini
[Service]
LoadCredentialEncrypted=tap:/etc/prediction-treasury/tap.cred
ExecStart=
ExecStart=/etc/prediction-treasury/run-funding.sh --execute
```

The host-encrypted credential is passed on stdin to the funding adapter. The adapter requires exactly 22 automatic destinations, no manual approvals and the expected sender. Never place a tap key in Docker configuration, a shared environment file or the reservation service.

Only the separately authorized reservation unit receives the following override.

```ini
[Service]
ExecStart=
ExecStart=/etc/prediction-treasury/run-trading.sh --execute
```

After reviewing the resulting units, reload systemd and enable only the authorized timers. A timer can fire immediately on activation and repeats five minutes after its last job completes. A reservation still needs Chainworker execution. Monitor the service results and verified receipts. To revert to previews, follow the [pause and reconciliation steps](../../../../../../docs/prediction-service.md#operation-on-chainworker-qro), remove the execution overrides and reload systemd. Keep the image pins in place and preserve all pending receipts.
