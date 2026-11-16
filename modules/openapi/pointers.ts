// JSON Pointer helpers for OpenAPI component references: RFC 6901 token escaping, URI-fragment
// decoding and resolution against one exported schema resource. They live apart from `$ref`
// rebasing so the (security-relevant) "resolve only inside this resource" rule has one home.

import type { JSONSchemaValue } from '#modules/schema';

import { escapePointerToken, isPlainRecord } from './guards.js';

function pointerChild(pointer: string, token: string): string {
  return `${pointer}/${escapePointerToken(token)}`;
}

function decodePointerFragment(fragment: string): string[] | undefined {
  let decoded: string;

  try {
    decoded = decodeURIComponent(fragment);
  } catch {
    return undefined;
  }

  if (!decoded.startsWith('/')) {
    return undefined;
  }

  return decoded
    .slice(1)
    .split('/')
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** Resolves decoded JSON Pointer tokens against the exported resource; `undefined` when missing. */
function resolvePointer(root: JSONSchemaValue, tokens: readonly string[]): unknown {
  let current: unknown = root;

  for (const token of tokens) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return undefined;
      current = current[Number(token)];
    } else if (isPlainRecord(current)) {
      if (!Object.hasOwn(current, token)) return undefined;
      current = current[token];
    } else {
      return undefined;
    }
  }

  return current;
}

function isSchemaValue(value: unknown): value is JSONSchemaValue {
  return typeof value === 'boolean' || isPlainRecord(value);
}

export { decodePointerFragment, isSchemaValue, pointerChild, resolvePointer };
