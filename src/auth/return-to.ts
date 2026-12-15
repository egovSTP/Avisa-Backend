/**
 * returnTo: where the browser goes after login. Only a relative path on Avisa-Frontend's
 * own origin is accepted; anything else becomes "/". This is the open-redirect guard of
 * /auth/login.
 */

export const DEFAULT_RETURN_TO = '/';
const MAX_LENGTH = 2_048;

/** Stand-in origin to resolve the path against; never contacted. */
const PROBE_ORIGIN = 'https://frontend.invalid';

/**
 * Returns `value` normalised (path, query, fragment) when it is a relative path that
 * stays on our origin, otherwise "/". Refused on purpose: absolute URLs, scheme-relative
 * `//host`, backslashes (browsers read `/\host` as `//host`), control characters, and
 * anything that does not start with "/".
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > MAX_LENGTH) {
    return DEFAULT_RETURN_TO;
  }
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) {
    return DEFAULT_RETURN_TO;
  }
  let url: URL;
  try {
    url = new URL(value, PROBE_ORIGIN);
  } catch {
    return DEFAULT_RETURN_TO;
  }
  if (url.origin !== PROBE_ORIGIN) return DEFAULT_RETURN_TO;
  // Dot segments can collapse into a scheme-relative path: "/..//evil.example".
  if (url.pathname.startsWith('//')) return DEFAULT_RETURN_TO;
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The absolute URL to redirect to: `returnTo` on Avisa-Frontend. Checked again after
 * resolution, so a path that somehow resolves elsewhere lands on the root.
 */
export function frontendUrl(origin: string, returnTo: string): string {
  const base = new URL(origin);
  const target = new URL(safeReturnTo(returnTo), base);
  return target.origin === base.origin ? target.href : new URL(DEFAULT_RETURN_TO, base).href;
}
