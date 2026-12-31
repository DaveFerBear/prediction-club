import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { getAddress, isAddress, zeroAddress, type Address } from 'viem';
import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const address = z
  .string()
  .refine((value) => isAddress(value) && value !== zeroAddress)
  .transform((value) => getAddress(value));
const origin = z.object({ clubId: id, creatorId: id }).strict();
const originsSchema = z.object({ trustedCreatorIds: z.array(id), clubs: z.array(origin) }).strict();
const approval = origin.extend({
  agentUserId: id,
  safe: address,
  scope: z.enum(['auto', 'manual']),
  approvedBy: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_@.+-]{0,127}$/),
  approvedAt: z
    .string()
    .datetime()
    .refine((value) => Date.parse(value) <= Date.now()),
});
const policySchema = z
  .object({ enabled: z.boolean(), sender: address, approvals: z.array(approval) })
  .strict();

export type FundingApproval = z.infer<typeof approval> & { sender: Address };
export type FundingScope = FundingApproval['scope'];

export class FundingPolicyError extends Error {
  constructor(
    readonly code:
      | 'INVALID_FUNDING_POLICY'
      | 'FUNDING_DISABLED'
      | 'FUNDING_NOT_APPROVED'
      | 'FUNDING_IDENTITY_MISMATCH'
  ) {
    super(code);
  }
}

function invalid(): never {
  throw new FundingPolicyError('INVALID_FUNDING_POLICY');
}

// Both files are operator inputs. Never fall back to the agent list, a slug or the X roster.
function readFile<T>(path: string | undefined, schema: z.ZodType<T, z.ZodTypeDef, unknown>): T {
  if (!path || !isAbsolute(path)) invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || stat.size > 2 * 1024 * 1024) invalid();
    const text = readFileSync(fd, 'utf8');
    const parsed: unknown = JSON.parse(text);
    // All fields use literal ASCII tokens without spaces. Require a lossless round trip
    // to reject duplicate keys (especially "enabled" or "scope") hidden by JSON.parse.
    if (text.replace(/[ \r\n\t]/g, '') !== JSON.stringify(parsed)) invalid();
    return schema.parse(parsed);
  } finally {
    closeSync(fd);
  }
}

function loadFundingPolicy() {
  try {
    const policy = readFile(process.env.AGENT_FUNDING_POLICY_FILE, policySchema);
    if (!policy.enabled) throw new FundingPolicyError('FUNDING_DISABLED');
    const origins = readFile(process.env.AGENT_FUNDING_ORIGINS_FILE, originsSchema);
    const creators = new Set(origins.trustedCreatorIds);
    if (creators.size !== origins.trustedCreatorIds.length) invalid();
    const clubs = new Map<string, string>();
    for (const { clubId, creatorId } of origins.clubs) {
      if (!creators.has(creatorId) || clubs.has(clubId)) invalid();
      clubs.set(clubId, creatorId);
    }
    const approved = new Set<string>();
    const wallets = new Set([policy.sender]);
    for (const { clubId, creatorId, safe } of policy.approvals) {
      if (approved.has(clubId) || wallets.has(safe) || clubs.get(clubId) !== creatorId) invalid();
      approved.add(clubId);
      wallets.add(safe);
    }
    return policy;
  } catch (error) {
    // File paths, JSON parse excerpts and untrusted fields do not belong in worker logs.
    if (error instanceof FundingPolicyError) throw error;
    invalid();
  }
}

// Queue discovery only. Reauthorize each individual transfer at signing time.
export function approvedClubIds(scope: FundingScope): string[] {
  return loadFundingPolicy()
    .approvals.filter((entry) => entry.scope === scope)
    .map((entry) => entry.clubId);
}

export function fundingApproval(clubId: string, scope: FundingScope): FundingApproval {
  const policy = loadFundingPolicy();
  const entry = policy.approvals.find((a) => a.clubId === clubId && a.scope === scope);
  if (!entry) throw new FundingPolicyError('FUNDING_NOT_APPROVED');
  return { ...entry, sender: policy.sender };
}

// Use the current DB and signer identities. Reload both files even after a successful preview.
export function authorizeFunding(input: {
  clubId: string;
  creatorId: string | null;
  agentUserId: string;
  safe: string;
  sender: string;
  scope: FundingScope;
}): FundingApproval {
  const entry = fundingApproval(input.clubId, input.scope);
  if (
    input.creatorId !== entry.creatorId ||
    input.agentUserId !== entry.agentUserId ||
    !isAddress(input.safe) ||
    getAddress(input.safe) !== entry.safe ||
    !isAddress(input.sender) ||
    getAddress(input.sender) !== entry.sender
  ) {
    throw new FundingPolicyError('FUNDING_IDENTITY_MISMATCH');
  }
  return entry;
}
