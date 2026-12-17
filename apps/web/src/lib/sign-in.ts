// Keep the original search string intact, including nested market parameters.
// Check the normalized path too. Resolving dot segments can expose a leading //.
const localOrigin = 'https://return.invalid';
const fallback = '/dashboard';

export function signInReturnPath(input: unknown): string {
  if (
    typeof input !== 'string' ||
    !input.startsWith('/') ||
    input.startsWith('//') ||
    input.includes('\\') ||
    /\p{Cc}/u.test(input)
  )
    return fallback;

  const url = new URL(input, localOrigin);
  if (
    url.origin !== localOrigin ||
    url.pathname.startsWith('//') ||
    /^\/sign-in\/?$/.test(url.pathname) ||
    /%(?:25|2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(url.pathname)
  )
    return fallback;

  return url.pathname + url.search + url.hash;
}

export function signInHref(path: string) {
  return '/sign-in?next=' + encodeURIComponent(signInReturnPath(path));
}
