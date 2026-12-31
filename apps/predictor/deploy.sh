#!/usr/bin/env bash
# Provision or update only Predictor. Never copy a Chainworker environment or SSH to its host.
set -euo pipefail
cd "$(dirname "$0")/../.."

project=prediction-club
vm=predictor-qro
compute() { gcloud compute --project="$project" "$@"; }
fail() { echo "[predictor] $*" >&2; exit 1; }
mode=full
if [[ $# -eq 1 && ${1:-} == --update-teapaw-key ]]; then
  mode=teapaw
elif [[ $# -ne 0 ]]; then
  fail "Usage: bash apps/predictor/deploy.sh [--update-teapaw-key]"
fi
placement="$(compute instances list --filter='name=chainworker-qro' \
  --format='value(zone.basename(),networkInterfaces[0].subnetwork)')"
[[ -n "$placement" && "$placement" != *$'\n'* ]] || fail "Expected exactly one Chainworker."
read -r zone subnet <<< "$placement"
[[ -n "$zone" && -n "$subnet" ]] || fail "Missing Chainworker zone or subnet."
target="$(compute instances list --filter="name=$vm" \
  --format='value(zone.basename(),labels.service,networkInterfaces[0].subnetwork,status)')"
if [[ -n "$target" ]]; then
  [[ "$target" == "$zone"$'\t'predictor$'\t'"$subnet"$'\t'RUNNING ]] ||
    fail "Existing $vm has unexpected placement, service label or status. No changes made."
elif [[ "$mode" == teapaw ]]; then
  fail "Updating the TeaPaw key requires an existing Predictor VM."
fi

# Build exactly the committed inputs, even in a checkout with unrelated changes.
revision="$(git rev-parse HEAD)"
image="prediction-club-predictor:${revision:0:12}"
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
git archive "$revision" package.json yarn.lock tsconfig.json apps/predictor/Dockerfile \
  apps/predictor/Dockerfile.dockerignore apps/predictor/{package.json,tsconfig.json,src} \
  packages/shared/{package.json,tsconfig.json,src} | tar -x -C "$build"
docker buildx build --platform linux/amd64 --load -f "$build/apps/predictor/Dockerfile" -t "$image" "$build"

if [[ -z "$target" ]]; then
  compute instances create "$vm" --zone="$zone" --subnet="$subnet" \
    --machine-type=e2-small --image-project=debian-cloud --image-family=debian-12 \
    --boot-disk-type=pd-balanced --boot-disk-size=20GB --labels=service=predictor \
    --metadata=block-project-ssh-keys=TRUE --no-service-account --no-scopes
fi
compute instances describe "$vm" --zone="$zone" --format='json(labels,metadata.items,serviceAccounts)' |
  node -e '
    const vm = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const blocked = vm.metadata?.items?.some(
      item => item.key === "block-project-ssh-keys" && item.value.toLowerCase() === "true"
    );
    if (vm.labels?.service !== "predictor" || vm.serviceAccounts?.length || !blocked) {
      console.error("Unexpected Predictor VM identity or SSH policy. Aborting before SSH.");
      process.exit(1);
    }
  '
remote() { compute ssh "$vm" --zone="$zone" --ssh-flag=-T --command="$1"; }
for attempt in {1..15}; do
  if remote 'true' </dev/null; then break; fi
  [[ "$attempt" != 15 ]] || fail "SSH unavailable on $vm in $zone."
  sleep 5
done
if [[ "$mode" == full ]]; then
  remote 'set -e
  if ! command -v docker >/dev/null; then
    sudo -n apt-get -o DPkg::Lock::Timeout=90 update -qq
    sudo -n apt-get -o DPkg::Lock::Timeout=90 install -y -qq docker.io
  fi
  sudo -n systemctl enable --now docker'
fi
docker save "$image" | gzip -1 | remote 'sudo -n docker load'
echo "[predictor] Installed $image on $vm in $zone."

# Stream only the worker allowlist over SSH. Never put a credential on a command line.
umask 077
node --env-file-if-exists="${PREDICTOR_ENV_FILE:-apps/predictor/.env}" - "$mode" > "$build/worker.env" <<'JS'
const keys = ['TEAPAW_API_KEY'];
if (process.argv[2] === 'full') {
  keys.push('PREDICTOR_CLUBS_JSON', 'PREDICTOR_SERVICE_TOKEN', 'OPENAI_API_KEY');
}
const invalid = keys.filter(k => !process.env[k]?.trim() || /[\r\n]/.test(process.env[k]));
if (invalid.length) {
  console.error('Missing or multiline settings:', invalid.join(', '), 'Worker left unchanged.');
  process.exit(1);
}
for (const k of keys) console.log(k + '=' + process.env[k]);
JS

# Verify credentials and a roster entry before stopping a running poller.
# The expired probe cannot pass the source age check or reach a market read.
remote_script="$(cat <<'REMOTE'
set -euo pipefail
umask 077
exec 9>/run/lock/prediction-predictor.lock
flock -n 9 || { echo "Predictor deployment already in progress." >&2; exit 1; }
settings="$(mktemp)"
candidate=
previous=
service=prediction-predictor
cleanup() {
  rm -f "$settings"
  if [[ -n "$candidate" ]]; then
    docker stop "$candidate" >/dev/null && docker rm "$candidate" >/dev/null || return 1
  fi
  if [[ -n "$previous" ]]; then
    docker rename "$previous" "$service"
    docker start "$service"
  fi
}
trap cleanup EXIT
cat > "$settings"
if [[ "$2" == teapaw ]]; then
  # Keep existing credentials on the VM. exec also requires the old worker to be running.
  docker exec "$service" node -e '
    const keys = ["PREDICTOR_CLUBS_JSON", "PREDICTOR_SERVICE_TOKEN", "OPENAI_API_KEY"];
    if (keys.some(k => !process.env[k]?.trim() || /[\r\n]/.test(process.env[k]))) {
      console.error("Existing Predictor settings incomplete. Worker left unchanged.");
      process.exit(1);
    }
    for (const k of keys) console.log(k + "=" + process.env[k]);
  ' >> "$settings"
fi
env_args=(--env-file "$settings" -e PREDICTOR_WEB_ORIGIN=https://0x1.club -e PREDICTOR_STATE_DIR=/var/lib/predictor)
docker run --rm "${env_args[@]}" "$1" node --import tsx -e '
  const { config } = require("./src/config.ts");
  const { createSubmitter, rosterProbe } = require("./src/submit.ts");
  const { loadInitialRoster } = require("./src/roster.ts");
  const { probeJson } = require("./src/teapaw-json.ts");
  let stage = "configuration";
  (async () => {
    const c = config(process.env);
    const signal = AbortSignal.timeout(45000);
    stage = "roster";
    await loadInitialRoster(c, signal);
    stage = "web";
    const result = await createSubmitter(c.webOrigin, c.serviceToken, signal)(rosterProbe(c.clubs));
    if (result.kind !== "skip" || result.reason !== "STALE_SOURCE") {
      throw new Error("Rejected web preflight");
    }
    stage = "TeaPaw JSON";
    await probeJson(c.teapawApiKey, signal);
  })().catch(error => {
    const status = Number.isInteger(error?.status) && error.status >= 100 && error.status < 600
      ? " HTTP " + error.status : "";
    const codes = ["pass_required", "challenge", "rate_limited", "forbidden", "maintenance",
      "invalid_json_page", "unexpected_profile", "unavailable", "oversized_body", "invalid_handle"];
    const reason = stage === "TeaPaw JSON" && codes.includes(error?.message)
      ? " " + error.message : "";
    console.error("Predictor " + stage + " preflight failed" + status + reason + ". Worker left unchanged.");
    process.exit(1);
  });
'
candidate="$(docker create --restart unless-stopped --init --stop-timeout 60 \
  --cpus 1 --memory 512m --pids-limit 100 --log-driver json-file \
  --log-opt max-file=5 --log-opt max-size=10m -v prediction-club-predictor_state:/var/lib/predictor \
  "${env_args[@]}" "$1")"
if docker container inspect "$service" >/dev/null 2>&1; then
  docker rename "$service" "$service-previous"
  previous="$service-previous"
  docker stop "$previous"
fi
docker rename "$candidate" "$service"
docker start "$service"
event=predictor.started
if [[ -z "$previous" ]]; then event=predictor.poll_complete; fi
for attempt in {1..30}; do
  if docker logs "$service" 2>&1 | grep -F "\"event\":\"$event\"" >/dev/null &&
    [[ "$(docker inspect --format '{{.State.Running}} {{.RestartCount}}' "$service")" == 'true 0' ]] &&
    docker exec "$service" test -w /var/lib/predictor; then
    candidate=
    if [[ -n "$previous" ]]; then
      backup="$previous"
      previous=
      docker rm "$backup"
    fi
    echo "[predictor] Started. Check subsequent polls for source or delivery errors."
    exit 0
  fi
  sleep 5
done
echo "[predictor] Startup failed. Rolling back." >&2
exit 1
REMOTE
)"
# The SSH login shell may be /bin/sh. Quote source as one POSIX shell word
# and leave standard input exclusively for the settings file.
quoted_script="$(printf '%s\n' "$remote_script" | sed "s/'/'\\\\''/g")"
remote "sudo -n bash -c '$quoted_script' -- $image $mode" < "$build/worker.env"
