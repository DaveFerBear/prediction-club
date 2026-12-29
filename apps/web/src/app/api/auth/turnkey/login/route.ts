import { NextRequest } from 'next/server';
import { apiError, apiResponse, validationError, serverError } from '@/lib/api';
import { getOrCreateUserFromTurnkeyIdentity } from '@/lib/auth';
import { setAppSessionCookie } from '@/lib/app-session';
import { googleLogin, verifyGoogleIdentity } from '@/lib/turnkey-auth';
import { resolveTurnkeyIdentityFromOidcToken, TurnkeyOidcRelinkError } from '@/lib/turnkey-server';

export async function POST(request: NextRequest) {
  try {
    const input = googleLogin.safeParse(await request.json().catch(() => null));
    if (!input.success) return validationError('Sign in with Google.');
    const { oidcToken } = input.data;
    const claims = await verifyGoogleIdentity(oidcToken).catch(() => null);
    if (!claims) return apiError('INVALID_IDENTITY', 'Sign in again with Google.', 401);
    const identity = await resolveTurnkeyIdentityFromOidcToken(oidcToken);
    if (identity.email !== claims.email)
      return apiError('INVALID_IDENTITY', 'Check your Google account.', 401);
    const user = await getOrCreateUserFromTurnkeyIdentity(identity);

    if (!user.turnkeySubOrgId || !user.turnkeyEndUserId) {
      throw new Error('Resolved user is missing Turnkey identity');
    }

    const response = apiResponse({
      user: {
        id: user.id,
        role: user.role,
        email: user.email,
        walletAddress: user.walletAddress,
        turnkeySubOrgId: user.turnkeySubOrgId,
        turnkeyEndUserId: user.turnkeyEndUserId,
      },
    });

    setAppSessionCookie(response, {
      userId: user.id,
      turnkeySubOrgId: user.turnkeySubOrgId,
      turnkeyEndUserId: user.turnkeyEndUserId,
    });

    return response;
  } catch (error) {
    if (error instanceof TurnkeyOidcRelinkError) {
      console.error('[auth:turnkey:login]', {
        event: 'oidc_miss_existing_email_inaccessible_suborg',
        code: error.code,
        message: error.message,
      });
      return apiError(
        'OIDC_RELINK_BLOCKED',
        'Your existing Turnkey identity needs manual recovery before sign in.',
        409
      );
    }
    return serverError('Failed to initialize session');
  }
}
