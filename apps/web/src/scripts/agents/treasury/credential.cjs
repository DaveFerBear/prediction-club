// Mount read-only at /app/apps/web/credential.cjs in the funding container.
'use strict';
// systemd opens the encrypted credential for this one process. Keep it out of
// image layers, Docker configuration, command arguments and diagnostics.
const fs = require('node:fs');
const { privateKeyToAccount } = require('viem/accounts');
const { isAddressEqual } = require('viem');
const { fundingDestinations } = require('./src/scripts/agents/funding-policy.ts');
try {
  const mode = process.argv[2];
  if (
    process.argv.length !== 3 ||
    !['check', 'fund'].includes(mode) ||
    process.env.AGENT_TAP_PRIVATE_KEY
  )
    throw new Error();
  const tap = fs.readFileSync(0, 'utf8').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(tap)) throw new Error();
  const account = privateKeyToAccount(tap);
  const { baseCount, approvals } = fundingDestinations();
  if (
    baseCount !== 22 ||
    approvals.length < baseCount ||
    approvals.length > 986 ||
    approvals.some(
      (entry) => entry.scope !== 'auto' || !isAddressEqual(entry.sender, account.address)
    )
  )
    throw new Error();
  console.log(
    '[treasury] ' + approvals.length + ' approved automatic destinations, sender verified'
  );
  if (mode === 'fund') {
    process.env.AGENT_TAP_PRIVATE_KEY = tap;
    process.argv = [process.execPath, 'fund-agent-wallets.ts', '--auto', '--execute'];
    require('./src/scripts/agents/fund-agent-wallets.ts');
  }
} catch {
  console.error('[treasury] Invalid credential or pilot scope');
  process.exitCode = 1;
}
