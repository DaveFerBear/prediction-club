#!/usr/bin/env bash
# On the Predictor VM, summarize an exact 48-hour window of production reads.
# Run beside benchmark.py in an owner-only directory. Uses no application keys.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
start="${1:?Expected the UTC predictor.started time}"
pilots="${2:-}"
[[ "$start" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$ ]] || exit 2
[[ -z "$pilots" || "$pilots" =~ ^[0-9]+(,[0-9]+)*$ ]] || exit 2
end=$(( $(date -u -d "$start" +%s) + 172801 ))
# Only the summary is written to disk. Docker retains its existing rotating logs.
# Include one second of lead-in in case stdout and Docker use different precision.
since=$(( $(date -u -d "$start" +%s) - 1 ))
while true; do
  now="$(date -u +%s)"
  if docker logs --since "$since" prediction-predictor 2>&1 |
    python3 -B benchmark.py --start "$start" --pilots "$pilots" --hours 48 > summary.tmp; then
    mv summary.tmp summary.json
    if ((now >= end)); then exit 0; fi
  elif ((now >= end + 600)); then
    echo "Unable to refresh report. Prior summary retained." >&2
    exit 1
  fi
  remaining=$((end - now))
  if ((remaining <= 0)); then sleep 60
  elif ((remaining < 900)); then sleep "$remaining"
  else sleep 900
  fi
done
