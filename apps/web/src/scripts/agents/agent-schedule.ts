import { getAddress, isAddress, zeroAddress } from 'viem';
import { loadAgentsConfig } from './agent-config';

import { scheduledSlugs } from '@/lib/agent-orders';

export function scheduledWallets(raw = process.env.AGENT_WRAP_SAFES_JSON) {
  const map = JSON.parse(raw || '{}') as Record<string, unknown>;
  const { agents } = loadAgentsConfig();
  const wallets = scheduledSlugs.map((slug) => {
    const matches = agents.filter((a) => a.clubSlug === slug);
    const agent = matches[0];
    const address = map?.[slug];
    if (
      matches.length !== 1 ||
      agent.id !== slug ||
      !agent.enabled ||
      agent.provider !== 'openai' ||
      typeof address !== 'string' ||
      !isAddress(address) ||
      address === zeroAddress
    )
      throw new Error('Scheduled agent inventory mismatch');
    return { kind: 'club' as const, slug, address: getAddress(address) };
  });
  if (new Set(wallets.map((w) => w.address)).size !== wallets.length)
    throw new Error('Duplicate scheduled wallet');
  return wallets;
}
