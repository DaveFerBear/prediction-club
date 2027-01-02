"""Use real atomic moves in a temporary journal. No Docker, database or signer."""
from contextlib import redirect_stdout, redirect_stderr
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SERVICE = Path(__file__).resolve().parents[2] / 'apps/web/src/scripts/agents/treasury'
SPEC = spec_from_file_location('first_match', SERVICE / 'first-match.py')
host = module_from_spec(SPEC)
SPEC.loader.exec_module(host)
CREDS = {
    'TURNKEY_API_BASE_URL': 'https://api.turnkey.com',
    'TURNKEY_API_PUBLIC_KEY': 'fixture-public',
    'TURNKEY_API_PRIVATE_KEY': 'fixture-signing-key',
    'POLYMARKET_RELAYER_URL': 'https://relayer-v2.polymarket.com',
    'POLY_BUILDER_API_KEY': 'fixture-builder',
    'POLY_BUILDER_SECRET': 'fixture-secret',
    'POLY_BUILDER_PASSPHRASE': 'fixture-passphrase',
}


class HostTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        state = root / 'state'
        state.mkdir()
        policy = root / 'trading/first-match.json'
        policy.parent.mkdir()
        self.initial = dict(enabledAt='2026-12-01T00:00:00Z', agentUserId='agent', clubs=[])
        policy.write_text(json.dumps(self.initial))
        (root / 'runner.env').write_text('NEXT_PUBLIC_PREDICTION_ORDERS_ENABLED=true\n')
        self.key = root / 'provisioning'
        self.key.write_text(json.dumps(CREDS))
        self.journal = state / 'club.json'
        self.pin = dict(clubId='club', slug='fan', walletId='wallet', agentUserId='agent')
        candidate = dict(clubId='club', slug='fan', requestId='predictor:fan:123:456')
        self.scan = dict(active=22, remaining=77, candidates=[candidate])
        self.log = StringIO()
        self.calls = []
        self.results = dict(scan=self.scan, create={'walletId': 'wallet'}, verify={'pin': self.pin})
        env = dict(PILOT_IMAGE='sha256:' + 'a'*64, FIRST_MATCH_AGENT_HASH='b'*64,
                   CREDENTIALS_DIRECTORY=str(root))
        for guard in [
            patch.multiple(host, ROOT=root, STATE=state, POLICY=policy),
            patch.dict(os.environ, env, clear=True),
            patch.object(os, 'getuid', return_value=0),
            patch.object(os, 'fchown'),
            patch.object(host.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=111, pw_gid=222)),
            patch.object(subprocess, 'run', side_effect=self.docker),
        ]:
            guard.start()
            self.addCleanup(guard.stop)

    def docker(self, args, **kwargs):
        request = json.loads(kwargs['input'])
        self.calls.append((args, request))
        mode = request['mode']
        if mode == 'create':
            claimed = json.loads(self.journal.read_bytes())
            self.assertEqual((claimed['state'], claimed['target']), ('creating', request['target']))
        result = self.results[mode]
        if isinstance(result, Exception):
            raise result
        return SimpleNamespace(stdout=json.dumps(result).encode())

    def tick(self, execute=True):
        args = ['first-match.py'] + (['--execute'] if execute else [])
        with patch.object(sys, 'argv', args), redirect_stdout(self.log), redirect_stderr(self.log):
            host.main()

    def modes(self):
        return [request['mode'] for _, request in self.calls]

    def record(self):
        return json.loads(self.journal.read_bytes())

    def policy(self):
        return json.loads(host.POLICY.read_bytes())

    def test_service_defaults_to_keyless_scan(self):
        service = (SERVICE / 'prediction-first-match.service').read_text().splitlines()
        self.assertEqual([s for s in service if s.startswith('ExecStart=')],
                         ['ExecStart=/etc/prediction-treasury/first-match.py'])
        self.assertFalse(any(s.startswith(('LoadCredential', 'ReadWritePaths=')) for s in service))
        self.assertIn('ProtectSystem=strict', service)
        self.assertIn('StateDirectoryMode=0700', service)
        self.assertIn('OnUnitInactiveSec=3min',
                      (SERVICE / 'prediction-first-match.timer').read_text().splitlines())
        del os.environ['CREDENTIALS_DIRECTORY']
        self.key.unlink()
        self.tick(execute=False)
        self.assertEqual(self.modes(), ['scan'])
        args, payload = self.calls[0]
        self.assertEqual(payload, {'mode': 'scan'})
        self.assertIn('111:222', args)
        self.assertIn('--read-only', args)
        self.assertIn('--pull=never', args)
        self.assertIn('--cap-drop=ALL', args)
        self.assertIn('--security-opt=no-new-privileges', args)
        mounts = [arg for arg in args if arg.startswith('type=bind,')]
        self.assertEqual(len(mounts), 3)
        self.assertTrue(all(arg.endswith(',readonly') for arg in mounts))
        self.assertEqual(self.policy(), self.initial)
        self.assertFalse(self.journal.exists())
        self.assertIn('candidates=1', self.log.getvalue())
        self.assertNotIn('predictor:fan', self.log.getvalue())

    def test_execution_requires_dedicated_credential_and_clean_runner(self):
        self.key.unlink()
        with self.assertRaises((ValueError, FileNotFoundError)):
            self.tick()
        self.assertFalse(self.journal.exists())
        self.assertNotIn('create', self.modes())
        for bad in ({}, dict(CREDS, POLY_BUILDER_SECRET=''),
                    dict(CREDS, TURNKEY_API_BASE_URL='https://invalid.test')):
            self.key.write_text(json.dumps(bad))
            with self.assertRaises(ValueError):
                self.tick()
            self.assertFalse(self.journal.exists())
        self.key.write_text(json.dumps(CREDS))
        for key in ('AGENT_TAP_PRIVATE_KEY', 'TURNKEY_API_PRIVATE_KEY', 'POLY_BUILDER_SECRET'):
            (host.ROOT / 'runner.env').write_text(f'{key}=unexpected\n')
            with self.assertRaises(ValueError):
                self.tick()
        self.assertFalse(self.journal.exists())
        self.assertEqual(self.policy(), self.initial)

    def test_overlapping_run_stops_before_any_worker_request(self):
        with patch.object(host.fcntl, 'flock', side_effect=BlockingIOError) as lock:
            with self.assertRaises(BlockingIOError):
                self.tick()
            self.assertEqual(lock.call_args[0][1], host.fcntl.LOCK_EX | host.fcntl.LOCK_NB)
        self.assertEqual(self.calls, [])
        self.assertFalse(self.journal.exists())

    def test_uncertain_create_is_held_even_when_the_same_request_returns(self):
        self.results['create'] = subprocess.TimeoutExpired('mock', 360)
        with self.assertRaises(subprocess.TimeoutExpired):
            self.tick()
        self.assertEqual(self.record()['state'], 'creating')
        self.tick()
        self.assertEqual(self.modes(), ['scan', 'create', 'scan'])
        self.assertIn('attention=1', self.log.getvalue())
        self.assertEqual(self.policy(), self.initial)

    def test_retry_verification_at_capacity_without_recreating_or_leaking_keys(self):
        self.results['verify'] = ValueError('not yet finalized')
        self.tick()
        self.assertEqual(self.record()['state'], 'verifying')
        self.assertEqual(self.policy(), self.initial)
        self.scan['remaining'] = 0
        self.results['verify'] = {'pin': self.pin}
        self.tick(execute=False)
        self.assertEqual(self.record()['state'], 'verifying')
        self.tick()
        self.assertEqual(self.modes(), ['scan', 'create', 'verify', 'scan', 'scan', 'verify'])
        self.assertEqual(self.calls[2][1]['target'], self.calls[-1][1]['target'])
        self.assertEqual(self.record()['state'], 'activated')
        self.assertEqual(self.policy(), dict(self.initial, clubs=[self.pin]))
        for args, request in self.calls:
            if request['mode'] == 'create':
                self.assertEqual(request['secrets'], CREDS)
            else:
                self.assertNotIn('secrets', request)
            self.assertNotIn(str(self.key), args)
            for value in CREDS.values():
                self.assertNotIn(value, str(args) + self.log.getvalue() +
                                 self.journal.read_text() + host.POLICY.read_text())

    def test_capacity_and_one_creation_per_tick(self):
        self.scan['candidates'].append(dict(clubId='other', slug='other', requestId='other'))
        self.scan['remaining'] = 0
        self.tick()
        self.assertEqual(self.modes(), ['scan'])
        self.scan['remaining'] = 2
        self.tick()
        self.assertEqual(self.modes(), ['scan', 'scan', 'create', 'verify'])
        self.assertFalse((host.STATE / 'other.json').exists())

    def test_failed_final_journal_rename_never_duplicates_a_pin_or_reverses_revocation(self):
        atomic = host.atomic

        def fail_final_write(path, value, group=None):
            if value.get('state') == 'activated':
                raise OSError('interrupted')
            atomic(path, value, group)

        with patch.object(host, 'atomic', side_effect=fail_final_write):
            self.tick()
        self.assertEqual(self.record()['state'], 'verifying')
        self.assertEqual(self.policy()['clubs'], [self.pin])
        self.tick()
        self.assertEqual(self.record()['state'], 'activated')
        self.assertEqual(self.policy()['clubs'], [self.pin])
        host.POLICY.write_text(json.dumps(self.initial))
        self.tick()
        self.assertEqual(self.modes(), ['scan', 'create', 'verify', 'scan', 'scan'])
        self.assertEqual(self.policy(), self.initial)

    def test_mismatched_wallet_or_changed_cutoff_never_publishes(self):
        self.results['verify'] = {'pin': dict(self.pin, walletId='wrong')}
        self.tick()
        self.assertEqual(self.record()['state'], 'verifying')
        self.assertEqual(self.policy(), self.initial)
        self.results['verify'] = {'pin': self.pin}
        changed = dict(self.initial, enabledAt='2026-12-02T00:00:00Z')
        host.POLICY.write_text(json.dumps(changed))
        self.tick()
        self.assertEqual(self.policy(), changed)
        self.assertEqual(self.record()['state'], 'verifying')


if __name__ == '__main__':
    unittest.main()
