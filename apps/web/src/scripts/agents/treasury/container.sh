# Sourced by the two root-owned launchers. Select a local, reviewed image
# independently for each service. Never fall back to a tag or pull an image.
fail() { echo "[treasury] $1" >&2; exit 1; }

digest=${PILOT_IMAGE:-}
digest=${digest#sha256:}
case "$digest" in *[!a-f0-9]*) fail "Invalid image ID" ;; esac
[ "${#digest}" -eq 64 ] && [ "${PILOT_IMAGE:-}" = "sha256:$digest" ] || fail "Set PILOT_IMAGE to a full sha256 image ID"

# Only credential.cjs in the isolated funding process may inject the tap key.
[ -z "${AGENT_TAP_PRIVATE_KEY+x}" ] || fail "Unexpected tap credential"
awk '/^[[:space:]]*AGENT_TAP_PRIVATE_KEY([[:space:]=]|$)/ {exit 1}' /etc/prediction-treasury/runner.env ||
  fail "A readable, keyless runner.env is required"

uid=$(id -u prediction-treasury)
gid=$(id -g prediction-treasury)
[ "$uid" -gt 0 ] && [ "$gid" -gt 0 ] || fail "Invalid treasury account"

run_worker() {
  exec /usr/bin/docker run --rm --pull=never --read-only --tmpfs /tmp:rw,nosuid,nodev,size=32m \
    --cap-drop=ALL --security-opt=no-new-privileges --user "$uid:$gid" --memory=384m \
    --env-file /etc/prediction-treasury/runner.env \
    --mount type=bind,src=/etc/prediction-treasury/policy,dst=/policy,readonly \
    --entrypoint node "$@"
}
