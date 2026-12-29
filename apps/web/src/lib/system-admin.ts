// Club roles only authorize operations within that club.
export function isSystemAdmin(userId: string): boolean {
  if (!userId) return false;
  return process.env.ADMIN_USER_IDS?.split(',').some((id) => id.trim() === userId) ?? false;
}
