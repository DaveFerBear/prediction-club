#!/bin/sh
set -eu
. /etc/prediction-treasury/container.sh

case "$#:${1-}" in
  1:--queue-health)
    run_worker --name prediction-treasury-health \
      --mount type=bind,src=/etc/prediction-treasury/queue-health.cjs,dst=/app/apps/web/queue-health.cjs,readonly \
      "$PILOT_IMAGE" --import tsx queue-health.cjs
    ;;
  0:|1:--dry-run)
    run_worker --name prediction-treasury "$PILOT_IMAGE" --import tsx \
      src/scripts/agents/fund-agent-wallets.ts --auto --dry-run
    ;;
  1:--execute)
    : "${CREDENTIALS_DIRECTORY:?Expected a systemd credential}"
    run_worker --name prediction-treasury -i \
      --mount type=bind,src=/etc/prediction-treasury/credential.cjs,dst=/app/apps/web/credential.cjs,readonly \
      "$PILOT_IMAGE" --import tsx credential.cjs fund < "$CREDENTIALS_DIRECTORY/tap"
    ;;
  *) fail "Expected --queue-health, --dry-run or --execute" ;;
esac
