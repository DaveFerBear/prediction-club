'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { test } = require('node:test');

test('first-match host journal, keyless preview and systemd safeguards', () => {
  const result = spawnSync('python3', ['-I', '-B', join(__dirname, 'first_match_host.py')], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    timeout: 20000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
