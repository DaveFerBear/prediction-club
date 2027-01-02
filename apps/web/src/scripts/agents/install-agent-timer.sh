#!/usr/bin/env bash
# Run as root on the worker VM. Preparation never submits a prediction.
set -euo pipefail
umask 077
fail() { echo "[club-agents] $*" >&2; exit 1; }

[[ $EUID == 0 ]] || fail "Run as root"
[[ $# == 4 ]] || fail "Expected IMAGE_ID UTC_HOUR UTC_MINUTE prepare|enable"
image=$1
action=$4
[[ $image =~ ^sha256:[a-f0-9]{64}$ ]] || fail "Expected a local Docker image ID"
[[ $2 =~ ^([0-9]|[01][0-9]|2[0-3])$ && $3 =~ ^[0-5]?[0-9]$ ]] || fail "Invalid UTC time"
[[ $action == prepare || $action == enable ]] || fail "Invalid action"
# Build the calendar and selector together so every UTC slot has exactly one club.
hour=$((10#$2 % 4))
printf -v minute '%02d' "$((10#$3))"
hours=
slots=
for slug in openai-predicts hft-gods daily-sports macro-pulse crypto-vol-swing us-politics-daily; do
  printf -v hh '%02d' "$hour"
  hours+="${hours:+,}$hh"
  slots+="$hh:$minute) club=$slug ;; "
  hour=$((hour+4))
done

name=prediction-club-agents
units=("$name.service" "$name.timer")
dir=/etc/systemd/system
settings=/etc/prediction-club-agents/runner.env
marker='# Managed by prediction-club install-agent-timer.sh'
exec 9>"/run/$name-install.lock"
flock -n 9 || fail "Another installation is in progress"
[[ -f $settings && ! -L $settings && $(stat -c '%u:%a' "$settings") == 0:600 ]] ||
  fail "Expected a regular root-owned 0600 file at $settings"
[[ $(/usr/bin/docker image inspect --format '{{.Id}}' "$image") == "$image" ]] ||
  fail "Runner image is missing"

# Only the fixed readiness token leaves Docker. Never print the worker environment.
worker_check='{{if and (eq .State.Status "running") (eq .State.Health.Status "healthy")}}{{range .Config.Env}}{{if eq . "CHAINWORKER_MODE=full"}}ready{{end}}{{end}}{{end}}'
if grep -Fxq 'AGENT_PROTOCOL_V2=true' "$settings"; then
  # A rollback to a CTF-only worker must also stop dual-protocol intake.
  worker_check='{{$full := false}}{{$v2 := false}}{{range .Config.Env}}{{if eq . "CHAINWORKER_MODE=full"}}{{$full = true}}{{end}}{{if eq . "AGENT_PROTOCOL_V2=true"}}{{$v2 = true}}{{end}}{{end}}{{if and $full $v2 (eq .State.Status "running") (eq .State.Health.Status "healthy")}}ready{{end}}'
fi
stage=$(mktemp -d "$dir/.$name.XXXXXXXX")
trap 'rm -f "$stage/$name.service" "$stage/$name.timer"; rmdir "$stage"' EXIT
cat > "$stage/$name.service" <<UNIT
$marker
[Unit]
Description=Run the Prediction Club strategy assigned to this UTC minute
After=docker.service network-online.target

[Service]
Type=oneshot
TimeoutStartSec=30min
ExecStartPre=/usr/bin/test -f $settings
ExecStartPre=/bin/bash -o pipefail -ec '/usr/bin/stat -c %%u:%%a $settings | /usr/bin/grep -Fxq 0:600'
ExecStartPre=:/bin/bash -o pipefail -ec '/usr/bin/docker container inspect --format "\$1" prediction-chainworker | /usr/bin/grep -Fxq ready' -- '$worker_check'
# An off-slot or delayed start must never run the unfiltered --commit command.
ExecStart=:/bin/bash -euc 'now=\$(/usr/bin/date -u +%%H:%%M); \\
    case "\$now" in $slots*) echo "[club-agents] No slot at \$now UTC"; exit 0 ;; esac; \\
    exec /usr/bin/docker "\$@" --club="\$club"' -- \\
    run --rm --pull=never --name $name --init \\
    --read-only --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777 \\
    --cap-drop=ALL --security-opt=no-new-privileges --user=node \\
    --cpus=0.5 --memory=512m --pids-limit=128 --env-file $settings \\
    $image node --import tsx src/scripts/agents/scheduled-agents.ts --commit
UNIT
cat > "$stage/$name.timer" <<UNIT
$marker
[Unit]
Description=Run one Prediction Club strategy every four hours UTC

[Timer]
OnCalendar=*-*-* $hours:$minute:00 UTC
AccuracySec=1s
Persistent=false
Unit=$name.service

[Install]
WantedBy=timers.target
UNIT

# Refuse aliases, overrides and vendor units, even if our target file is absent.
paths=$(systemd-analyze unit-paths)
changed=false
for unit in "${units[@]}"; do
  while IFS= read -r path; do
    [[ ! -d $path/$unit.d ]] || fail "Unexpected override directory for $unit"
    [[ $path == "$dir" || ( ! -e $path/$unit && ! -L $path/$unit ) ]] ||
      fail "Another $unit exists in $path"
  done <<< "$paths"
  target=$dir/$unit
  if [[ -e $target || -L $target ]]; then
    [[ -f $target && ! -L $target && -O $target && $(head -n 1 "$target") == "$marker" ]] ||
      fail "Refusing to replace unmanaged $target"
  fi
  cmp -s "$stage/$unit" "$target" || changed=true
done
wants=$dir/timers.target.wants/$name.timer
if [[ -e $wants || -L $wants ]]; then
  [[ -L $wants && $(readlink -f "$wants") == "$dir/$name.timer" && -f $dir/$name.timer ]] ||
    fail "Unexpected timer enablement link"
fi
systemd-analyze verify "$stage/$name.service" "$stage/$name.timer"

if [[ $action == prepare ]]; then
  if [[ $changed == true ]]; then
    # Suspend only our existing timer until the new units are explicitly enabled.
    if [[ -f $dir/$name.timer ]]; then
      systemctl disable --now "$name.timer"
    fi
    for unit in "${units[@]}"; do
      chmod 0644 "$stage/$unit"
      mv -T "$stage/$unit" "$dir/$unit"
    done
  fi
  systemctl daemon-reload
else
  [[ $changed == false ]] || fail "Prepare this image and schedule first"
fi

for unit in "${units[@]}"; do
  [[ $(systemctl show --property=FragmentPath --value "$unit") == "$dir/$unit" &&
     $(systemctl show --property=LoadState --value "$unit") == loaded &&
     $(systemctl show --property=NeedDaemonReload --value "$unit") == no &&
     -z $(systemctl show --property=DropInPaths --value "$unit") ]] ||
    fail "Unexpected or stale systemd configuration for $unit"
done
if [[ $action == enable ]]; then
  /usr/bin/docker container inspect --format "$worker_check" prediction-chainworker |
    grep -Fxq ready || fail "Chainworker must be healthy and in full mode"
  systemctl enable --now "$name.timer"
  systemctl is-enabled --quiet "$name.timer"
  systemctl is-active --quiet "$name.timer"
  systemctl show --property=NextElapseUSecRealtime "$name.timer"
fi
echo "[club-agents] $action complete for $hours:$minute UTC"
