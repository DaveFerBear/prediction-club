import { createHash } from 'crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';

export type TurnkeyIdentity = {
  turnkeySubOrgId: string;
  turnkeyEndUserId: string;
  walletAddress?: string;
  email?: string;
};

export const googleLogin = z
  .object({
    oidcToken: z.string().trim().min(1).max(8192),
    providerName: z.literal('Google').optional(),
  })
  .strict();

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

export async function verifyGoogleIdentity(
  token: string,
  nonce?: string,
  audience = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID,
  keys: JWTVerifyGetKey = googleKeys
) {
  if (!audience) throw new Error('Missing Google client ID');
  const { payload } = await jwtVerify(token, keys, {
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'sub', 'iat', 'email'],
    ...(nonce ? { maxTokenAge: '5m' } : {}),
  });
  if (
    payload.email_verified !== true ||
    typeof payload.email !== 'string' ||
    !payload.sub ||
    (nonce && payload.nonce !== nonce) ||
    (payload.azp && payload.azp !== audience)
  ) {
    throw new Error('Invalid Google identity');
  }
  return { sub: payload.sub, email: payload.email.toLowerCase().trim() };
}

/**
 * Compatibility fallback while legacy code still expects a walletAddress.
 * Deterministically derives a pseudo EVM address from Turnkey identity.
 */
export function deriveCompatibilityWalletAddress(input: {
  turnkeySubOrgId: string;
  turnkeyEndUserId: string;
}): string {
  const digest = createHash('sha256')
    .update(`${input.turnkeySubOrgId}:${input.turnkeyEndUserId}`)
    .digest('hex');
  return `0x${digest.slice(0, 40)}`;
}
