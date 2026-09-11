// Minimal ULID-compatible id generator + a single now() wrapper for epoch-ms timestamps.
// Zero dependency, no Bun-only globals (uses `globalThis.crypto`, available under Bun and Node).

// Crockford base32 - excludes I, L, O, U to avoid visual ambiguity with 1/0.
// cspell:disable-next-line
const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ENCODING_LEN = ENCODING.length;
const TIME_LEN = 10; // 48-bit time, base32-encoded
const RANDOM_LEN = 16; // 80-bit randomness, base32-encoded

function encodeTime(time: number, length: number): string {
  let remaining = time;
  let encoded = '';

  for (let i = 0; i < length; i++) {
    const mod = remaining % ENCODING_LEN;
    encoded = ENCODING[mod] + encoded;
    remaining = (remaining - mod) / ENCODING_LEN;
  }

  return encoded;
}

function encodeRandom(length: number): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);

  let encoded = '';
  for (let i = 0; i < length; i++) {
    encoded += ENCODING[bytes[i] % ENCODING_LEN];
  }

  return encoded;
}

/** Wraps `Date.now()` so timestamps flow through one injectable seam (models/scopes can override
 *  it for deterministic tests) instead of being called ad hoc across the module. */
function now(): number {
  return Date.now();
}

/** Generates a sortable, ULID-compatible id: 48-bit time-ms prefix + 80-bit randomness, both
 *  Crockford base32 - lexicographic order matches creation order. Not a strict ULID conformance
 *  implementation (e.g. no monotonicity guard within the same millisecond), which is enough for
 *  "framework-generated, sortable row id" (see modules/data/README.md). */
function createId(time: number = now()): string {
  return encodeTime(time, TIME_LEN) + encodeRandom(RANDOM_LEN);
}

export { createId, now };
