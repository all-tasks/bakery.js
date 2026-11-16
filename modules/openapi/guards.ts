// Small type guards shared by the OpenAPI generator's stages. Kept in one place so "is this a
// plain JSON object?" has exactly one answer everywhere; `typeof value === 'object'` alone would
// also accept arrays, `Date`, `Map` and class instances.

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** RFC 6901 JSON Pointer token escaping (`~` first, then `/`). */
function escapePointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

// RFC 3986 fragment content is `*( pchar / "/" / "?" )`; pchar covers unreserved characters and
// sub-delims. Percent-encoding only what a fragment cannot contain keeps references readable
// (`$defs` stays `$defs`) while still producing a valid URI fragment for any property name.
const FRAGMENT_UNSAFE = /[^A-Za-z0-9\-._~!$&'()*+,;=:@/?]/gu;

/** Encodes one already-escaped JSON Pointer token for use inside a `#/...` URI fragment. */
function encodeFragmentToken(token: string): string {
  return token.replace(FRAGMENT_UNSAFE, (character) => encodeURIComponent(character));
}

export { encodeFragmentToken, escapePointerToken, isPlainRecord, isStringArray };
