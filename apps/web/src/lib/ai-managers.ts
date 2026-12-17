import agentsFile from '@/scripts/agents/agents.json';

// Only configuration is known here. A person may still place an individual pick.
const configured = new Map(
  agentsFile.agents
    .filter((agent) => agent.enabled)
    .map((agent) => [agent.clubSlug, agent.model.toUpperCase()])
);

export function aiModelForClub(slug: string) {
  return configured.get(slug) ?? null;
}
