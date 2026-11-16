// `$ref` rebasing for exported schema resources. The registry's strict export returns a
// self-contained JSON Schema resource whose local references are relative to that resource
// (`#`, `#/$defs/Node`). Embedding such a resource under `components.schemas` changes what `#`
// means, so every local reference must be rebased onto the component that now owns the resource:
//
//   $ref: "#"                -> "#/components/schemas/input.user"
//   $ref: "#/$defs/Node"     -> "#/components/schemas/input.user/$defs/Node"
//
// Only JSON Schema positions are traversed. Values under `examples`, `default`, `const` and `enum`
// are data: a business object that happens to contain a "$ref" string there is never rewritten.
//
// Supported resource profile (P1103 §9): no `$id`, no `$anchor`/`$dynamicAnchor`/`$dynamicRef`, no
// custom `$vocabulary`, and only local JSON Pointer references. External/relative URIs, anchors and
// cross-registry bare names are rejected rather than guessed or fetched. `$defs` structure is kept
// as-is, and `$schema` is stripped from schema positions because OpenAPI 3.1 fixes the dialect.

import type { JSONSchemaValue } from '#modules/schema';

import { errorDiagnostic } from './diagnostics.js';
import { encodeFragmentToken, escapePointerToken, isPlainRecord } from './guards.js';
import { decodePointerFragment, isSchemaValue, pointerChild, resolvePointer } from './pointers.js';
import type { OpenAPIDiagnostic, OpenAPIDiagnosticCode } from './types.js';

interface RebaseIdentity {
  schemaId: string;
  io: 'input' | 'output';
  routeKey?: string;
}

const SINGLE_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'additionalProperties',
  'additionalItems',
  'unevaluatedProperties',
  'unevaluatedItems',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'contentSchema',
]);
const ARRAY_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'allOf',
  'anyOf',
  'oneOf',
  'prefixItems',
]);
const MAP_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
]);

function schemaDiagnostic(
  code: OpenAPIDiagnosticCode,
  message: string,
  identity: RebaseIdentity,
  pointer: string,
): OpenAPIDiagnostic {
  return errorDiagnostic(code, message, {
    schemaId: identity.schemaId,
    io: identity.io,
    pointer,
    ...(identity.routeKey === undefined ? {} : { routeKey: identity.routeKey }),
  });
}

function rebaseRefValue(
  value: unknown,
  pointer: string,
  root: JSONSchemaValue,
  componentName: string,
  identity: RebaseIdentity,
  diagnostics: OpenAPIDiagnostic[],
): string | undefined {
  if (typeof value !== 'string' || value === '') {
    diagnostics.push(
      schemaDiagnostic(
        'SCHEMA_SHAPE_INVALID',
        '$ref must be a non-empty string',
        identity,
        pointer,
      ),
    );
    return undefined;
  }

  const componentRef = `#/components/schemas/${componentName}`;

  if (value === '#') {
    return componentRef;
  }
  if (!value.startsWith('#')) {
    diagnostics.push(
      schemaDiagnostic(
        'SCHEMA_REF_EXTERNAL',
        `"${value}" is an external or relative reference; only local "#" and "#/..." references are supported`,
        identity,
        pointer,
      ),
    );
    return undefined;
  }

  const tokens = decodePointerFragment(value.slice(1));

  if (tokens === undefined) {
    diagnostics.push(
      schemaDiagnostic(
        'SCHEMA_REF_ANCHOR',
        `"${value}" is not a JSON Pointer fragment; anchor references are not supported`,
        identity,
        pointer,
      ),
    );
    return undefined;
  }

  const target = resolvePointer(root, tokens);

  if (!isSchemaValue(target)) {
    diagnostics.push(
      schemaDiagnostic(
        'SCHEMA_REF_UNRESOLVED',
        `"${value}" does not resolve to a schema inside this resource`,
        identity,
        pointer,
      ),
    );
    return undefined;
  }

  const suffix = tokens
    .map((token) => `/${encodeFragmentToken(escapePointerToken(token))}`)
    .join('');

  return `${componentRef}${suffix}`;
}

function rebaseMap(
  value: Record<string, unknown>,
  pointer: string,
  root: JSONSchemaValue,
  componentName: string,
  identity: RebaseIdentity,
  diagnostics: OpenAPIDiagnostic[],
): Record<string, JSONSchemaValue> {
  const output: Record<string, JSONSchemaValue> = {};

  for (const key of Object.keys(value)) {
    output[key] = rebaseSchema(
      value[key],
      pointerChild(pointer, key),
      root,
      componentName,
      identity,
      diagnostics,
    );
  }

  return output;
}

function rebaseArray(
  value: unknown[],
  pointer: string,
  root: JSONSchemaValue,
  componentName: string,
  identity: RebaseIdentity,
  diagnostics: OpenAPIDiagnostic[],
): JSONSchemaValue[] {
  return value.map((item, index) =>
    rebaseSchema(
      item,
      pointerChild(pointer, String(index)),
      root,
      componentName,
      identity,
      diagnostics,
    ),
  );
}

const UNSUPPORTED_KEYWORDS: ReadonlyMap<string, { code: OpenAPIDiagnosticCode; message: string }> =
  new Map([
    ['$id', { code: 'SCHEMA_ID_UNSUPPORTED', message: 'resources with $id are not supported' }],
    [
      '$anchor',
      { code: 'SCHEMA_ANCHOR_UNSUPPORTED', message: 'anchor declarations are not supported' },
    ],
    [
      '$dynamicAnchor',
      { code: 'SCHEMA_ANCHOR_UNSUPPORTED', message: 'anchor declarations are not supported' },
    ],
    [
      '$dynamicRef',
      { code: 'SCHEMA_DYNAMIC_REF_UNSUPPORTED', message: '$dynamicRef is not supported' },
    ],
    [
      '$vocabulary',
      { code: 'SCHEMA_VOCABULARY_UNSUPPORTED', message: 'custom $vocabulary is not supported' },
    ],
    [
      '$recursiveRef',
      {
        code: 'SCHEMA_ANCHOR_UNSUPPORTED',
        message: 'legacy recursive references are not supported',
      },
    ],
    [
      '$recursiveAnchor',
      {
        code: 'SCHEMA_ANCHOR_UNSUPPORTED',
        message: 'legacy recursive references are not supported',
      },
    ],
    [
      'dependencies',
      {
        code: 'SCHEMA_SHAPE_INVALID',
        message:
          'legacy "dependencies" is not a draft-2020-12 keyword; use "dependentSchemas" or "dependentRequired"',
      },
    ],
  ]);

function rebaseKeyword(
  output: Record<string, unknown>,
  key: string,
  value: unknown,
  pointer: string,
  root: JSONSchemaValue,
  componentName: string,
  identity: RebaseIdentity,
  diagnostics: OpenAPIDiagnostic[],
): void {
  if (key === '$schema') return;

  const unsupported = UNSUPPORTED_KEYWORDS.get(key);

  if (unsupported !== undefined) {
    diagnostics.push(schemaDiagnostic(unsupported.code, unsupported.message, identity, pointer));
    return;
  }
  if (SINGLE_SCHEMA_KEYWORDS.has(key)) {
    output[key] = rebaseSchema(value, pointer, root, componentName, identity, diagnostics);
    return;
  }
  if (key === 'items') {
    output[key] = Array.isArray(value)
      ? rebaseArray(value, pointer, root, componentName, identity, diagnostics)
      : rebaseSchema(value, pointer, root, componentName, identity, diagnostics);
    return;
  }
  if (ARRAY_SCHEMA_KEYWORDS.has(key)) {
    if (Array.isArray(value)) {
      output[key] = rebaseArray(value, pointer, root, componentName, identity, diagnostics);
    } else {
      diagnostics.push(
        schemaDiagnostic(
          'SCHEMA_SHAPE_INVALID',
          `${key} must be an array of schemas`,
          identity,
          pointer,
        ),
      );
    }
    return;
  }
  if (MAP_SCHEMA_KEYWORDS.has(key)) {
    if (isPlainRecord(value)) {
      output[key] = rebaseMap(value, pointer, root, componentName, identity, diagnostics);
    } else {
      diagnostics.push(
        schemaDiagnostic(
          'SCHEMA_SHAPE_INVALID',
          `${key} must be an object of schemas`,
          identity,
          pointer,
        ),
      );
    }
    return;
  }

  output[key] = value;
}

function rebaseSchema(
  value: unknown,
  pointer: string,
  root: JSONSchemaValue,
  componentName: string,
  identity: RebaseIdentity,
  diagnostics: OpenAPIDiagnostic[],
): JSONSchemaValue {
  if (typeof value === 'boolean') return value;
  if (!isPlainRecord(value)) {
    diagnostics.push(
      schemaDiagnostic(
        'SCHEMA_SHAPE_INVALID',
        'schema position must be an object or a boolean',
        identity,
        pointer,
      ),
    );
    return {};
  }

  const output: Record<string, unknown> = {};

  for (const key of Object.keys(value)) {
    const childPointer = pointerChild(pointer, key);

    if (key === '$ref') {
      const ref = rebaseRefValue(
        value.$ref,
        childPointer,
        root,
        componentName,
        identity,
        diagnostics,
      );

      if (ref !== undefined) output.$ref = ref;
      continue;
    }

    rebaseKeyword(
      output,
      key,
      value[key],
      childPointer,
      root,
      componentName,
      identity,
      diagnostics,
    );
  }

  return output;
}

/**
 * rebaseResource - Copies one exported resource into an OpenAPI component schema, rewriting local
 *                  `$ref`s and rejecting the resource features this version cannot embed safely.
 *
 * @returns The rewritten resource (always JSON-safe) and every diagnostic raised while walking it.
 */
function rebaseResource(
  resource: JSONSchemaValue,
  componentName: string,
  identity: RebaseIdentity,
): { resource: JSONSchemaValue; diagnostics: OpenAPIDiagnostic[] } {
  const diagnostics: OpenAPIDiagnostic[] = [];
  const rebased = rebaseSchema(resource, '', resource, componentName, identity, diagnostics);

  return { resource: rebased, diagnostics };
}

export default rebaseResource;

export type { RebaseIdentity };
