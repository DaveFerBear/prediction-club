#!/bin/sh
# Install in /etc/prediction-treasury, owned by root with mode 0700.
# Use a rebuilt worker.Dockerfile image containing the reservation modules.
# Pin the image digest and change --dry-run to --execute only for an approved launch.
set -eu
: "${PILOT_IMAGE:?Set the reviewed treasury image digest in the service}"
exec /usr/bin/docker run --rm --read-only --tmpfs /tmp:rw,nosuid,nodev,size=32m \
  --cap-drop=ALL --security-opt=no-new-privileges --memory=384m \
  --user "$(id -u prediction-treasury):$(id -g prediction-treasury)" \
  --env-file /etc/prediction-treasury/runner.env \
  -v /etc/prediction-treasury/policy:/policy:ro \
  -v /etc/prediction-treasury/trading:/trading:ro \
  -e PREDICTOR_TRADING_POLICY_FILE=/trading/policy.json \
  --entrypoint node "$PILOT_IMAGE" --import tsx src/scripts/agents/trade-predictor.ts --dry-run
