#!/usr/bin/python3
"""Root-owned launcher. Only a dedicated systemd credential can enable creation."""
import datetime
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys
import tempfile

ROOT = Path('/etc/prediction-treasury')
STATE = Path('/var/lib/prediction-first-match')
POLICY = ROOT / 'trading/first-match.json'


def require(ok):
    if not ok:
        raise ValueError('first-match guard')


def atomic(path, value, group=None):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as tmp:
        json.dump(value, tmp, separators=(',', ':'))
        tmp.flush()
        if group is not None:
            os.fchown(tmp.fileno(), 0, group)
            os.fchmod(tmp.fileno(), 0o640)
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def worker(mode, target=None, credential=None):
    image, identity = os.environ['PILOT_IMAGE'], os.environ['FIRST_MATCH_AGENT_HASH']
    require(re.fullmatch('sha256:[a-f0-9]{64}', image) and re.fullmatch('[a-f0-9]{64}', identity))
    user = pwd.getpwnam('prediction-treasury')
    require(user.pw_uid and user.pw_gid)
    args = ['/usr/bin/docker', 'run', '--rm', '--pull=never', '--read-only',
            '--tmpfs', '/tmp:rw,nosuid,nodev,size=32m', '--cap-drop=ALL',
            '--security-opt=no-new-privileges', '--user', f'{user.pw_uid}:{user.pw_gid}',
            '--memory=384m', '--pids-limit=128', '--env-file', str(ROOT / 'runner.env'),
            '-e', 'PREDICTOR_TRADING_POLICY_FILE=/trading/policy.json',
            '-e', 'FIRST_MATCH_AGENT_HASH=' + identity]
    for src, dst in [('policy', '/policy'), ('trading', '/trading'),
                     ('review/manifest.json', '/manifest.json')]:
        args.extend(['--mount', f'type=bind,src={ROOT / src},dst={dst},readonly'])
    args.extend(['-i', '--entrypoint', 'node', image, '--import', 'tsx',
                 'src/scripts/agents/first-match.ts'])
    payload = dict(mode=mode)
    if target:
        payload['target'] = target
    if mode == 'create':
        payload['secrets'] = credential
    result = subprocess.run(args, input=json.dumps(payload).encode(), stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, check=True, timeout=360)
    return json.loads(result.stdout)


def publish(path, record, group):
    target = record['target']
    policy = json.loads(POLICY.read_bytes())
    require(record['enabledAt'] == policy['enabledAt'])
    # If the host stopped between the two atomic renames, never append twice.
    present = next((p for p in policy['clubs'] if p['clubId'] == target['clubId']), None)
    if present is None:
        pin = worker('verify', target)['pin']
        require(pin['walletId'] == target['walletId'] and pin['clubId'] == target['clubId']
                and pin['slug'] == record['slug'] and pin['agentUserId'] == policy['agentUserId'])
        # The keyless container validated the full resulting policy, including base pins.
        require(json.loads(POLICY.read_bytes()) == policy)
        policy['clubs'].append(pin)
        atomic(POLICY, policy, group)
    else:
        require(present['walletId'] == target['walletId'])
    atomic(path, dict(record, state='activated'))


def advance(scan, credential, group):
    attention = verifying = activated = 0
    for path in sorted(STATE.glob('*.json')):
        record = json.loads(path.read_bytes())
        if record['state'] == 'creating':
            attention += 1  # Ambiguous outcome. Only an operator may reconcile.
        elif record['state'] == 'verifying':
            try:
                publish(path, record, group)
                activated += 1
            except Exception:
                verifying += 1  # Only a read-only verification may be retried.
        else:
            require(record['state'] == 'activated')
    if scan['remaining'] > 0:
        for candidate in scan['candidates']:
            club = candidate['clubId']
            require(re.fullmatch('[A-Za-z0-9_-]{1,128}', club))
            path = STATE / (club + '.json')
            if path.exists():
                continue
            claimed = datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')
            target = dict(clubId=club, requestId=candidate['requestId'], claimedAt=claimed)
            record = dict(state='creating', slug=candidate['slug'], target=target,
                          enabledAt=json.loads(POLICY.read_bytes())['enabledAt'])
            # Durable intent before any external action. A timeout is never a retry signal.
            atomic(path, record)
            target['walletId'] = worker('create', target, credential)['walletId']
            record['state'] = 'verifying'
            atomic(path, record)
            try:
                publish(path, record, group)
                activated += 1
            except Exception:
                verifying += 1
            break  # at most one new wallet per interval
    print(f'[first-match] activated={activated} verifying={verifying} attention={attention}')


def main():
    require(os.getuid() == 0 and sys.argv[1:] in ([], ['--execute']))
    execute = bool(sys.argv[1:])
    require(not re.search(r'^\s*(AGENT_TAP_PRIVATE_KEY|TURNKEY_\w+|POLY_BUILDER_\w+)\s*(=|$)',
                          (ROOT / 'runner.env').read_text(), re.M))
    with (STATE / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        scan = worker('scan')
        print(f"[first-match] execute={execute} active={scan['active']} "
              f"candidates={len(scan['candidates'])} remaining={scan['remaining']}", flush=True)
        if execute:
            key = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'provisioning'
            require(key.is_file() and 0 < key.stat().st_size < 12288)
            secret = json.loads(key.read_bytes())
            require(set(secret) == {'TURNKEY_API_PUBLIC_KEY', 'TURNKEY_API_PRIVATE_KEY',
                                    'TURNKEY_API_BASE_URL', 'POLYMARKET_RELAYER_URL',
                                    'POLY_BUILDER_API_KEY', 'POLY_BUILDER_SECRET',
                                    'POLY_BUILDER_PASSPHRASE'}
                    and all(isinstance(v, str) and v.strip() for v in secret.values())
                    and secret['TURNKEY_API_BASE_URL'] == 'https://api.turnkey.com'
                    and secret['POLYMARKET_RELAYER_URL'] == 'https://relayer-v2.polymarket.com')
            advance(scan, secret, pwd.getpwnam('prediction-treasury').pw_gid)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('[first-match] guard or provider failure, inspect local journal before recovery')
