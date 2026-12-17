import type { ScopedMutator } from 'swr';

// Revalidation is best effort. Failure never changes the outcome of a transfer.
export async function refreshClubBalances(
  mutate: ScopedMutator,
  slug: string,
  options: { skipWallet?: boolean } = {}
) {
  const club = `/api/clubs/${slug}`;
  const keys = [club, `${club}/balance`, '/api/user/balance', '/api/profile/wallets'];
  if (!options.skipWallet) keys.push(`${club}/wallet`);
  else keys.push(`${club}/predictions`, '/api/clubs', '/api/clubs/public', '/api/home');
  await Promise.allSettled(keys.map((key) => mutate(key)));
}
