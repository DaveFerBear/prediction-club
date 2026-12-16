#!/usr/bin/env bash
# Install/update the chainworker VM. LOGGING_ONLY=true skips package changes.
set -euo pipefail

LOGGING_ONLY="${LOGGING_ONLY:-false}"
if [[ "${SKIP_SSH:-false}" != true ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  DEPLOY_ENV_FILE="${DEPLOY_ENV_FILE:-${SCRIPT_DIR}/.env}"
  if [[ -f "$DEPLOY_ENV_FILE" ]]; then
    settings="$(node "$SCRIPT_DIR/scripts/generate-env.js" --settings "$DEPLOY_ENV_FILE")"
    while IFS= read -r setting; do
      name="${setting%%=*}"
      if [[ -n "$name" && -z "${!name:-}" ]]; then export "$setting"; fi
    done <<< "$settings"
  fi
  : "${GCP_PROJECT_ID:?Missing GCP_PROJECT_ID}" "${GCP_ZONE:?Missing GCP_ZONE}" "${GCP_VM_NAME:?Missing GCP_VM_NAME}"
  TARGET_HOST="${GCP_VM_USER:+${GCP_VM_USER}@}${GCP_VM_NAME}"
  printf -v setup_flags 'ADD_DOCKER_GROUP=%q LOGGING_ONLY=%q' "${ADD_DOCKER_GROUP:-false}" "$LOGGING_ONLY"
  gcloud compute ssh "$TARGET_HOST" --zone="$GCP_ZONE" --project="$GCP_PROJECT_ID" \
    --command "$setup_flags SKIP_SSH=true bash -s" < "$SCRIPT_DIR/vm-setup.sh"
  exit 0
fi

if [[ "$LOGGING_ONLY" != true ]]; then
  sudo apt-get update -y
  sudo apt-get install -y curl python3-yaml
  if ! command -v docker >/dev/null; then
    sudo apt-get install -y docker.io
    sudo systemctl enable --now docker
  fi
  if [[ "${ADD_DOCKER_GROUP:-false}" == true ]]; then
    sudo usermod -aG docker "$USER"
  fi
  if ! systemctl cat google-cloud-ops-agent.service >/dev/null 2>&1; then
    installer="$(mktemp)"
    trap 'rm -f "$installer"' EXIT
    curl -fsS https://dl.google.com/cloudagents/add-google-cloud-ops-agent-repo.sh -o "$installer"
    sudo bash "$installer" --also-install
  fi
fi

# Ops Agent reads config.yaml. Keep unrelated receivers and pipelines intact.
echo "[setup] Configuring Docker logs in the Ops Agent main config"
sudo python3 - /etc/google-cloud-ops-agent/config.yaml <<'PY'
from pathlib import Path
import os
import subprocess
import sys
import tempfile

try:
    import yaml
except ImportError:
    sys.exit("The logging step requires python3-yaml. Install it or run full VM setup.")

config = Path(sys.argv[1])
before = config.read_text() if config.exists() else None
try:
    data = yaml.safe_load(before or "")
except yaml.YAMLError:
    sys.exit("Cannot parse existing Ops Agent config. No changes made.")
if data is None:
    data = {}

def section(parent, name):
    if not isinstance(parent, dict) or not isinstance(parent.setdefault(name, {}), dict):
        sys.exit("Unexpected Ops Agent section: " + name)
    return parent[name]

def ensure(parent, name, value):
    if parent.setdefault(name, value) != value:
        sys.exit("Conflicting Ops Agent setting: " + name + ". No changes made.")

logging = section(data, "logging")
ensure(section(logging, "receivers"), "docker", {
    "type": "files",
    "include_paths": ["/var/lib/docker/containers/*/*-json.log"],
    "record_log_file_path": True,
})
ensure(section(logging, "processors"), "docker_json", {"type": "parse_json"})
pipeline = section(section(section(logging, "service"), "pipelines"), "docker")
ensure(pipeline, "receivers", ["docker"])
ensure(pipeline, "processors", ["docker_json"])

def replace(text):
    with tempfile.NamedTemporaryFile("w", dir=config.parent, delete=False) as tmp:
        tmp.write(text)
        if config.exists():
            stat = config.stat()
            os.fchown(tmp.fileno(), stat.st_uid, stat.st_gid)
            os.fchmod(tmp.fileno(), stat.st_mode & 0o777)
    os.replace(tmp.name, config)

# Preserve existing comments when adding logging to a default or metrics-only file.
original = yaml.safe_load(before or "") or {}
if data == original:
    print("[setup] Docker log collection is already configured.")
    sys.exit(0)
if "logging" not in original:
    candidate = (before or "").rstrip() + "\n" + yaml.safe_dump({"logging": logging})
else:
    candidate = yaml.safe_dump(data, sort_keys=False)
if yaml.safe_load(candidate) != data:
    sys.exit("Could not merge Ops Agent config. No changes made.")
replace(candidate)
try:
    subprocess.run(["systemctl", "restart", "google-cloud-ops-agent"], check=True)
    subprocess.run(["systemctl", "is-active", "--quiet", "google-cloud-ops-agent"], check=True)
except BaseException:
    if before is None:
        config.unlink()
    else:
        replace(before)
    subprocess.run(["systemctl", "restart", "google-cloud-ops-agent"])
    sys.exit("Ops Agent restart failed. Original config restored.")
PY

echo "[setup] VM logging setup complete."
