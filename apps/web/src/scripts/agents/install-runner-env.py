"""Install a new root-only scheduler configuration on the existing worker host."""

import json
import os
from pathlib import Path
import stat
import subprocess
import sys


def install():
    if os.geteuid() != 0:
        raise ValueError("Root required")
    directory = Path("/etc/prediction-club-agents")
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("Invalid directory")
    raw = json.load(sys.stdin)
    if set(raw) != {"OPENAI_API_KEY", "AGENT_WRAP_SAFES_JSON"}:
        raise ValueError("Unexpected settings")
    # Reuse only the DB and RPC settings already deployed to this host.
    source = subprocess.check_output([
        "/usr/bin/docker", "inspect", "--format", "{{json .Config.Env}}", "prediction-chainworker"
    ])
    worker = dict(entry.split("=", 1) for entry in json.loads(source))
    env = {
        **raw,
        "DATABASE_URL": worker["DATABASE_URL"],
        "POLYGON_RPC_URL": worker["POLYGON_RPC_URL"],
        "NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED": "true",
    }
    if worker.get("POLYMARKET_BUILDER_CODE"):
        env["POLYMARKET_BUILDER_CODE"] = worker["POLYMARKET_BUILDER_CODE"]
    for value in env.values():
        if not isinstance(value, str) or not value.strip() or any(ch in value for ch in "\r\n\x00"):
            raise ValueError("Invalid environment setting")
    os.umask(0o077)
    with (directory / "runner.env").open("x", encoding="utf-8") as target:
        for key, value in env.items():
            target.write(f"{key}={value}\n")
    print("[agent:schedule] Installed root-only runner settings")


if __name__ == "__main__":
    try:
        install()
    except Exception:
        sys.exit("Settings installation failed. Verify permissions and existing configuration.")
