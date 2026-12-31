import { getOptionalStringArg, parseFundingFilters } from './shared';

export function fundingCommand(argv: string[]) {
  if (argv.length === 1 && argv[0] === '--reconcile') return { scope: 'reconcile' } as const;
  const modes = argv.filter((arg) => arg === '--dry-run' || arg === '--execute');
  if (modes.length > 1) throw new Error('Specify one execution mode');
  const mode = modes[0] === '--execute' ? 'execute' : 'preview';
  const rest = argv.filter((arg) => arg !== modes[0]);
  if (rest.length === 1 && rest[0] === '--auto') return { scope: 'auto', mode } as const;
  const filters = parseFundingFilters(rest);
  const agent = getOptionalStringArg(filters, 'agent');
  const clubSlug = getOptionalStringArg(filters, 'club-slug');
  if (mode === 'execute' && !agent && !clubSlug)
    throw new Error('Specify an agent or club for a manual payment');
  return { scope: 'manual', mode, agent, clubSlug } as const;
}
