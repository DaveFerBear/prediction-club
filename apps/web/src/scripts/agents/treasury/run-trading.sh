#!/bin/sh
set -eu
. /etc/prediction-treasury/container.sh

case "$#:${1-}" in
  0:|1:--dry-run) mode=--dry-run ;;
  1:--execute) mode=--execute ;;
  *) fail "Expected --dry-run or --execute" ;;
esac

# Only the original pilot image needs source mounts. Docker refuses
# a missing bind source for any of these five fixed paths.
set --
case "${PILOT_SOURCE-image}" in
  image) ;;
  overlay)
    for src in apps/chainworker/src/controllers/predictor-policy.ts \
      apps/web/src/scripts/agents/predictor-trading.ts \
      apps/web/src/scripts/agents/trade-predictor.ts \
      apps/web/src/scripts/agents/agent-funding.ts \
      apps/web/src/scripts/agents/funding-eligibility.ts; do
      set -- "$@" --mount "type=bind,src=/opt/prediction-pilot-16-v1/$src,dst=/app/$src,readonly"
    done
    ;;
  *) fail "PILOT_SOURCE must be image or overlay" ;;
esac

run_worker --mount type=bind,src=/etc/prediction-treasury/trading,dst=/trading,readonly \
  -e PREDICTOR_TRADING_POLICY_FILE=/trading/policy.json "$@" \
  "$PILOT_IMAGE" --import tsx src/scripts/agents/trade-predictor.ts "$mode"
