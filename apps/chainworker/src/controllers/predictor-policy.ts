import { openSync, constants, fstatSync, closeSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { getAddress, isAddress, zeroAddress } from 'viem';
import { z } from 'zod';
import { scheduledSlugs } from '@prediction-club/shared';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const address = z
  .string()
  .refine((x) => isAddress(x) && x !== zeroAddress)
  .transform((x) => getAddress(x));
const pilot = z
  .object({
    enabled: z.literal(true),
    enabledAt: z
      .string()
      .datetime()
      .refine((x) => Date.parse(x) <= Date.now()),
    clubs: z
      .array(
        z
          .object({
            clubId: id,
            creatorId: id,
            agentUserId: id,
            walletId: id,
            authorId: z.string().regex(/^[1-9]\d{0,29}$/),
            handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/),
            slug: id.refine((x) => !scheduledSlugs.some((s) => x === s)),
            safe: address,
            owner: address,
          })
          .strict()
      )
      .min(1)
      .max(22),
  })
  .strict();

// This separately mounted, operator-controlled file is the trading kill switch.
// Re-read for every reservation, before signing and at the submission checkpoint.
export function predictorPolicy() {
  try {
    const path = process.env.PREDICTOR_TRADING_POLICY_FILE;
    if (!path || !isAbsolute(path)) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o022) !== 0 || stat.size > 65536) throw new Error();
      const raw = readFileSync(fd, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (raw.replace(/[ \r\n\t]/g, '') !== JSON.stringify(parsed)) throw new Error();
      const policy = pilot.parse(parsed);
      for (const key of ['clubId', 'walletId', 'slug', 'authorId', 'owner', 'safe'] as const)
        if (new Set(policy.clubs.map((c) => c[key])).size !== policy.clubs.length)
          throw new Error();
      if (new Set(policy.clubs.map((c) => c.agentUserId)).size !== 1) throw new Error();
      return policy;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error('Predictor trading disabled or invalid operator policy');
  }
}
