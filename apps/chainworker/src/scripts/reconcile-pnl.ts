import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { audit } from '../reconciliation/audit';
import { createPolygonAudit } from '../reconciliation/polygon';
import { readSnapshot } from '../reconciliation/reader';

function polygonUrl() {
  const from = (env: Record<string, string | undefined>) =>
    env.POLYGON_RPC_URL || env.NEXT_PUBLIC_POLYGON_RPC_URL;
  const configured = from(process.env);
  if (configured) return configured;
  for (const relative of ['../../.env', '../../../../.env', '../../../web/.env']) {
    const file = resolve(__dirname, relative);
    if (!existsSync(file)) continue;
    const url = from(parseEnv(readFileSync(file, 'utf8')));
    if (url) return url;
  }
  throw new Error('Missing Polygon RPC URL');
}

async function main() {
  const args = process.argv.slice(2);
  if (
    args.length &&
    !(args.length === 2 && args[0] === '--input' && args[1] && !args[1].startsWith('-'))
  ) {
    throw new Error(
      'Only a read-only audit is supported. Use no flags or --input <private JSON export>.'
    );
  }
  const exported = args.length ? JSON.parse(readFileSync(args[1], 'utf8')) : null;
  if (args.length && !Array.isArray(exported)) throw new Error('Invalid private JSON export');
  let offset = 0;
  const { rows, readAt } = readSnapshot(
    exported
      ? () => {
          const page = exported.slice(offset, offset + 500);
          offset += page.length;
          return page;
        }
      : undefined
  );
  if (exported && offset !== exported.length) throw new Error('Invalid private JSON export');
  const chain = await createPolygonAudit(polygonUrl());
  const report = await audit(rows, chain);
  process.stdout.write(
    JSON.stringify(
      {
        mode: 'read-only',
        source: exported ? 'export' : 'restricted-reader',
        databaseSnapshot: readAt,
        polygonFinalizedBlock: String(chain.block),
        units: '6-decimal collateral units (pUSD and USDC.e at face value)',
        delta: 'verified P&L less recorded P&L on the same verified settled positions',
        ...report,
      },
      null,
      2
    ) + '\n'
  );
}

main().catch((error: unknown) => {
  // Do not print response bodies, input data, stack traces, RPC URLs or keys.
  const message = error instanceof Error ? error.message : '';
  const safe =
    /^(Missing DATABASE_READONLY_URL|Reader lacks permission|Read-only lookup failed|Reader authentication failed|Unknown column or table|Unexpected database role|Restricted database lookup failed|Database changed during pagination|Empty or truncated database result|Missing snapshot metadata|Incomplete database snapshot|Invalid (?:round|ledger) snapshot|Only a read-only audit|Missing Polygon RPC URL|Invalid Polygon audit endpoint|Unable to identify Polygon chain|Unexpected audit chain|Polygon finality unavailable|Invalid finalized Polygon block|Invalid private JSON export)/;
  console.error(
    safe.test(message)
      ? message
      : 'Audit failed. Check the reader, snapshot format and Polygon RPC.'
  );
  process.exitCode = 1;
});
