#!/bin/sh
set -eu
. /etc/prediction-treasury/container.sh

run_with_policy() {
  case "${PILOT_FIRST_MATCH-false}" in
    false) ;;
    true)
      [ "${PILOT_SOURCE-image}" = image ] || fail "First-match requires the integrated image"
      set -- --mount type=bind,src=/etc/prediction-treasury/trading,dst=/trading,readonly \
        -e PREDICTOR_TRADING_POLICY_FILE=/trading/policy.json "$@"
      ;;
    *) fail "Invalid first-match setting" ;;
  esac
  run_worker "$@"
}

# The original image predates the per-club source cutoff. Use the same
# reviewed funding module as the reservation process on that host.
run_funding() {
  case "${PILOT_SOURCE-image}" in
    image) ;;
    overlay)
      src=apps/web/src/scripts/agents/agent-funding.ts
      set -- --mount "type=bind,src=/opt/prediction-pilot-16-v1/$src,dst=/app/$src,readonly" "$@"
      ;;
    *) fail "PILOT_SOURCE must be image or overlay" ;;
  esac
  run_with_policy "$@"
}

case "$#:${1-}" in
  1:--queue-health)
    run_with_policy --name prediction-treasury-health \
      --mount type=bind,src=/etc/prediction-treasury/queue-health.cjs,dst=/app/apps/web/queue-health.cjs,readonly \
      "$PILOT_IMAGE" --import tsx queue-health.cjs
    ;;
  0:|1:--dry-run)
    run_funding --name prediction-treasury "$PILOT_IMAGE" --import tsx \
      src/scripts/agents/fund-agent-wallets.ts --auto --dry-run
    ;;
  1:--execute)
    : "${CREDENTIALS_DIRECTORY:?Expected a systemd credential}"
    run_funding --name prediction-treasury -i \
      --mount type=bind,src=/etc/prediction-treasury/credential.cjs,dst=/app/apps/web/credential.cjs,readonly \
      "$PILOT_IMAGE" --import tsx credential.cjs fund < "$CREDENTIALS_DIRECTORY/tap"
    ;;
  *) fail "Expected --queue-health, --dry-run or --execute" ;;
esac
