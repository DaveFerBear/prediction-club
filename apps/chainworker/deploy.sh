#!/usr/bin/env bash
# Deploys only the @prediction-club/chainworker service.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "$REPO_ROOT"

DEPLOY_ENV_FILE="${DEPLOY_ENV_FILE:-${SCRIPT_DIR}/.env}"
if [[ -f "$DEPLOY_ENV_FILE" ]]; then
  settings="$(node "$SCRIPT_DIR/scripts/generate-env.js" --settings "$DEPLOY_ENV_FILE")"
  while IFS= read -r setting; do
    name="${setting%%=*}"
    if [[ -n "$name" && -z "${!name:-}" ]]; then export "$setting"; fi
  done <<< "$settings"
fi

require_var() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    echo "[deploy] Missing required env var: ${name}" >&2
    exit 1
  fi
}

command -v gcloud >/dev/null 2>&1 || {
  echo "[deploy] gcloud is required but was not found in PATH." >&2
  exit 1
}

GCP_ARTIFACT_REGION="${GCP_ARTIFACT_REGION:-us-central1}"
GCP_ARTIFACT_REPO="${GCP_ARTIFACT_REPO:-prediction-club}"
GCP_IMAGE_NAME="${GCP_IMAGE_NAME:-prediction-chainworker}"
GCP_IMAGE_TAG="${GCP_IMAGE_TAG:-$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)}"
DOCKER_BUILD_PLATFORM="${DOCKER_BUILD_PLATFORM:-linux/amd64}"
SKIP_BUILD_PUSH="${SKIP_BUILD_PUSH:-false}"
GCP_VM_USER="${GCP_VM_USER:-}"
SERVICE_NAME="${SERVICE_NAME:-prediction-chainworker}"
CHAINWORKER_ENV_FILE="${CHAINWORKER_ENV_FILE:-${SCRIPT_DIR}/.env}"
REMOTE_DOCKER_USE_SUDO="${REMOTE_DOCKER_USE_SUDO:-false}"

require_var "GCP_PROJECT_ID"
require_var "GCP_ZONE"
require_var "GCP_VM_NAME"

if [[ ! "$SERVICE_NAME" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]; then
  echo "[deploy] Invalid SERVICE_NAME" >&2
  exit 1
fi
docker_env="$(mktemp)"
trap 'rm -f "$docker_env"' EXIT
node "$SCRIPT_DIR/scripts/generate-env.js" --docker "$CHAINWORKER_ENV_FILE" "$docker_env"
echo "[deploy] Mode: $(sed -n 's/^CHAINWORKER_MODE=//p' "$docker_env")"

TARGET_HOST="$GCP_VM_NAME"
if [[ -n "$GCP_VM_USER" ]]; then
  TARGET_HOST="${GCP_VM_USER}@${GCP_VM_NAME}"
fi

IMAGE_URI="${GCP_ARTIFACT_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${GCP_ARTIFACT_REPO}/${GCP_IMAGE_NAME}:${GCP_IMAGE_TAG}"
REGISTRY_HOST="${GCP_ARTIFACT_REGION}-docker.pkg.dev"

echo "[deploy] Image: $IMAGE_URI"
echo "[deploy] VM: $TARGET_HOST ($GCP_ZONE)"
echo "[deploy] Service: $SERVICE_NAME"
echo "[deploy] Build platform: $DOCKER_BUILD_PLATFORM"
echo "[deploy] Skip build/push: $SKIP_BUILD_PUSH"

echo "[deploy] Checking Docker availability on VM"
docker_check='docker info >/dev/null'
if [[ "$REMOTE_DOCKER_USE_SUDO" == true ]]; then
  docker_check='sudo -n docker info >/dev/null'
fi
gcloud compute ssh "$TARGET_HOST" --zone="$GCP_ZONE" --project="$GCP_PROJECT_ID" \
  --command "$docker_check"

if [[ "$SKIP_BUILD_PUSH" == true ]]; then
  echo "[deploy] Reusing existing image: $IMAGE_URI"
else
  command -v docker >/dev/null || { echo '[deploy] Local Docker is required to build.' >&2; exit 1; }
  if ! gcloud artifacts repositories describe \
    "$GCP_ARTIFACT_REPO" \
    --location="$GCP_ARTIFACT_REGION" \
    --project="$GCP_PROJECT_ID" >/dev/null 2>&1; then
    echo "[deploy] Creating missing Artifact Registry repo: $GCP_ARTIFACT_REPO"
    gcloud artifacts repositories create "$GCP_ARTIFACT_REPO" \
      --location="$GCP_ARTIFACT_REGION" \
      --repository-format=docker \
      --description="Prediction Club container images" \
      --project="$GCP_PROJECT_ID"
  fi
  echo "[deploy] Configuring docker auth for Artifact Registry"
  gcloud auth configure-docker "${REGISTRY_HOST}" --quiet
  if docker buildx version >/dev/null 2>&1; then
    echo "[deploy] Building and pushing image via buildx"
    docker buildx build \
      --platform "$DOCKER_BUILD_PLATFORM" \
      -f "${SCRIPT_DIR}/Dockerfile" \
      -t "$IMAGE_URI" \
      --push \
      .
  else
    echo "[deploy] Building image"
    docker build --platform "$DOCKER_BUILD_PLATFORM" -f "${SCRIPT_DIR}/Dockerfile" -t "$IMAGE_URI" .
    echo "[deploy] Pushing image"
    docker push "$IMAGE_URI"
  fi
fi

# SSH stdin carries only the normalized literal env file. It never becomes shell
# source, a command argument, or a predictable file left behind on the VM.
printf -v remote_vars 'registry=%q image=%q service=%q use_sudo=%q' \
  "$REGISTRY_HOST" "$IMAGE_URI" "$SERVICE_NAME" "$REMOTE_DOCKER_USE_SUDO"
remote_script="$(cat <<'REMOTE'
set -eu
docker_cmd() {
  if [ "$use_sudo" = true ]; then sudo -n docker "$@"; else docker "$@"; fi
}
umask 077
env_file="$(mktemp)"
candidate=""
cleanup() {
  rm -f "$env_file"
  if [ -n "$candidate" ]; then docker_cmd rm "$candidate" >/dev/null || true; fi
}
trap cleanup EXIT
cat > "$env_file"
gcloud auth print-access-token | docker_cmd login -u oauth2accesstoken --password-stdin "https://$registry" >/dev/null
docker_cmd pull "$image"

# A legacy tag could otherwise ignore settlement-only and place new orders.
modes="$(docker_cmd image inspect --format '{{ index .Config.Labels "club.prediction.chainworker.modes" }}' "$image")"
if [ "$modes" != "settlement-only,full" ]; then
  echo "[deploy] Image does not advertise worker mode support. Build the current Dockerfile." >&2
  exit 1
fi
# A pilot host must retain its operator policy across image upgrades. Never
# give Chainworker access to the treasury credentials or funding directory.
set --
if docker_cmd container inspect "$service" >/dev/null 2>&1; then
  policy="$(docker_cmd container inspect --format '{{range .Mounts}}{{if eq .Destination "/trading"}}{{.Source}}{{end}}{{end}}' "$service")"
  if [ -n "$policy" ]; then
    test "$policy" = /etc/prediction-treasury/trading
    set -- --volume "$policy:/trading:ro" --group-add "$(id -g prediction-treasury)" \
      --env PREDICTOR_TRADING_POLICY_FILE=/trading/policy.json
    # Older images also advertise full mode, but lack the locked pre-submit
    # claim. Exercise the scope guard before stopping a healthy worker.
    docker_cmd run --rm --network none "$@" --entrypoint node "$image" --import tsx -e '
      const assert = require("node:assert/strict");
      const { orderScope } = require("./src/controllers/scheduled-order.ts");
      assert.equal(typeof require("./src/controllers/order-accounting.ts").claimOrder, "function");
      require("node:fs").accessSync(process.env.PREDICTOR_TRADING_POLICY_FILE, require("node:fs").constants.R_OK);
      const tx = { ledgerEntry: { findFirst: async () => null } };
      assert.rejects(orderScope(tx, {id: "predictor:invalid"}, {}), /Missing Predictor reservation/);
    '
  fi
fi
candidate="$(docker_cmd create "$@" --restart unless-stopped \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  --env-file "$env_file" "$image")"
rm -f "$env_file"

# Validate the replacement before stopping the running worker. Never overlap.
if docker_cmd container inspect "$service" >/dev/null 2>&1; then
  docker_cmd stop --time 90 "$service"
  docker_cmd rm "$service"
fi
docker_cmd rename "$candidate" "$service"
candidate=""
docker_cmd start "$service"

for attempt in $(seq 1 40); do
  health="$(docker_cmd container inspect --format '{{.State.Health.Status}}' "$service")"
  if [ "$health" = healthy ]; then exit 0; fi
  if [ "$health" != starting ]; then break; fi
  sleep 5
done
echo "[deploy] Worker heartbeat check failed. Inspect the container logs." >&2
exit 1
REMOTE
)"

echo "[deploy] Updating worker and waiting for a heartbeat"
gcloud compute ssh "$TARGET_HOST" --zone="$GCP_ZONE" --project="$GCP_PROJECT_ID" \
  --command "$remote_vars
$remote_script" < "$docker_env"
echo "[deploy] Worker is healthy."
