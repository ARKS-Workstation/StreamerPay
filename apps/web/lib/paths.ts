/**
 * A path on this site to send someone back to. Anything else (another host, `//host`, a scheme, a
 * backslash or whitespace that a browser might read as another host) goes home instead, so a form
 * cannot be used as an open redirect.
 */
export function sameSitePath(value: string | null | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || /[\\\s]/.test(value)) {
    return '/';
  }
  return value;
}
