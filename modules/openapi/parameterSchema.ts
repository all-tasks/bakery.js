// Parameter schema inspection: read one exported request schema resource and decide whether a
// property can be documented as an OpenAPI path/query parameter. Kept separate from the projection
// logic in `parameters.ts` so the strict subset rules (only string-typed properties with simple
// string constraints) live in one place.
//
// The root of a params/query resource may be behind a local `$ref`; that chain is resolved with a
// depth limit, and a `$ref` may only carry annotations (`title`, `description`, `$defs`, ...) -
// silently resolving "through" a structural sibling such as `oneOf` would document a schema the
// validator does not enforce.

import type { JSONSchemaValue } from '#modules/schema';

import type ComponentStore from './components.js';
import { errorDiagnostic } from './diagnostics.js';
import { escapePointerToken, isPlainRecord } from './guards.js';
import { decodePointerFragment, isSchemaValue, resolvePointer } from './pointers.js';
import type { OpenAPIDiagnostic } from './types.js';

interface ParameterIdentity {
  schemaId: string;
  io: 'input';
  routeKey: string;
}

interface ParameterRoot {
  componentName: string;
  /** JSON Pointer tokens from the component root to the effective object schema. */
  pointerTokens: string[];
  /** Raw exported resource - the base every local `$ref` in the resource resolves against. */
  raw: JSONSchemaValue;
  schema: Record<string, unknown>;
}

interface ResolvedSchema {
  schema: Record<string, unknown>;
  pointerTokens: string[];
}

interface ReferencedSchema {
  target: JSONSchemaValue;
  tokens: string[];
}

const MAX_REF_DEPTH = 32;

const REF_ANNOTATION_KEYS: ReadonlySet<string> = new Set([
  '$defs',
  '$schema',
  '$comment',
  'title',
  'description',
  'default',
  'deprecated',
  'examples',
]);
const ROOT_UNSUPPORTED_KEYS: ReadonlySet<string> = new Set([
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'minProperties',
  'maxProperties',
  'patternProperties',
  'propertyNames',
  'dependentRequired',
  'dependentSchemas',
  'dependencies',
]);
const PARAM_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  '$defs',
  '$schema',
  '$comment',
  'type',
  'enum',
  'const',
  'format',
  'pattern',
  'minLength',
  'maxLength',
  'default',
  'description',
  'title',
  'deprecated',
  'examples',
]);

function displayPointer(tokens: readonly string[]): string {
  return tokens.map((token) => `/${escapePointerToken(token)}`).join('');
}

function parameterDiagnostic(
  identity: ParameterIdentity,
  tokens: readonly string[],
  message: string,
): OpenAPIDiagnostic {
  const pointer = displayPointer(tokens);

  return errorDiagnostic('PARAM_SCHEMA_UNSUPPORTED', message, {
    routeKey: identity.routeKey,
    schemaId: identity.schemaId,
    io: identity.io,
    ...(pointer === '' ? {} : { pointer }),
  });
}

function hasOnlyRefAnnotations(record: Record<string, unknown>): boolean {
  return Object.keys(record).every((key) => key === '$ref' || REF_ANNOTATION_KEYS.has(key));
}

function readLocalRefTarget(
  ref: string,
  raw: JSONSchemaValue,
  identity: ParameterIdentity,
  tokens: readonly string[],
  diagnostics: OpenAPIDiagnostic[],
): ReferencedSchema | undefined {
  if (ref === '#') {
    return { target: raw, tokens: [] };
  }
  if (!ref.startsWith('#/')) {
    diagnostics.push(
      parameterDiagnostic(identity, tokens, `"${ref}" is not a local JSON Pointer reference`),
    );
    return undefined;
  }

  const fragments = decodePointerFragment(ref.slice(1));

  if (fragments === undefined) {
    diagnostics.push(
      parameterDiagnostic(identity, tokens, `"${ref}" is not a decodable JSON Pointer reference`),
    );
    return undefined;
  }

  const target = resolvePointer(raw, fragments);

  if (!isSchemaValue(target)) {
    diagnostics.push(
      parameterDiagnostic(
        identity,
        tokens,
        `"${ref}" does not resolve to a schema in this resource`,
      ),
    );
    return undefined;
  }

  return { target, tokens: fragments };
}

function resolveEffectiveSchema(
  value: unknown,
  raw: JSONSchemaValue,
  identity: ParameterIdentity,
  tokens: readonly string[],
  diagnostics: OpenAPIDiagnostic[],
  depth = 0,
): ResolvedSchema | undefined {
  if (!isPlainRecord(value)) {
    diagnostics.push(
      parameterDiagnostic(identity, tokens, 'parameter schema must be a JSON Schema object'),
    );
    return undefined;
  }
  if (value.$ref === undefined) {
    return { schema: value, pointerTokens: [...tokens] };
  }
  if (typeof value.$ref !== 'string' || value.$ref === '') {
    diagnostics.push(parameterDiagnostic(identity, tokens, 'parameter $ref must be a string'));
    return undefined;
  }
  if (!hasOnlyRefAnnotations(value) || depth >= MAX_REF_DEPTH) {
    diagnostics.push(
      parameterDiagnostic(
        identity,
        tokens,
        'parameter $ref may not be combined with structural keywords (or is self-recursive)',
      ),
    );
    return undefined;
  }

  const referenced = readLocalRefTarget(value.$ref, raw, identity, tokens, diagnostics);

  if (referenced === undefined) {
    return undefined;
  }

  return resolveEffectiveSchema(
    referenced.target,
    raw,
    identity,
    [...tokens, ...referenced.tokens],
    diagnostics,
    depth + 1,
  );
}

function checkRootSchema(
  schema: Record<string, unknown>,
  identity: ParameterIdentity,
  tokens: readonly string[],
  diagnostics: OpenAPIDiagnostic[],
): boolean {
  if (schema.type !== undefined && schema.type !== 'object') {
    diagnostics.push(
      parameterDiagnostic(identity, tokens, 'parameter root must be an object schema'),
    );
    return false;
  }
  for (const key of Object.keys(schema).sort()) {
    if (ROOT_UNSUPPORTED_KEYS.has(key)) {
      diagnostics.push(
        parameterDiagnostic(
          identity,
          tokens,
          `parameter root uses unsupported constraint "${key}"`,
        ),
      );
      return false;
    }
  }
  if (schema.additionalProperties === false || schema.unevaluatedProperties === false) {
    diagnostics.push(
      parameterDiagnostic(
        identity,
        tokens,
        'parameter root forbids undeclared properties, which OpenAPI cannot express',
      ),
    );
    return false;
  }
  if (schema.properties !== undefined && !isPlainRecord(schema.properties)) {
    diagnostics.push(
      parameterDiagnostic(identity, tokens, 'parameter root "properties" must be an object'),
    );
    return false;
  }
  if (schema.required !== undefined) {
    const required = schema.required;

    if (!Array.isArray(required) || required.some((name) => typeof name !== 'string')) {
      diagnostics.push(
        parameterDiagnostic(
          identity,
          tokens,
          'parameter root "required" must be an array of strings',
        ),
      );
      return false;
    }
  }

  return true;
}

function loadParameterRoot(
  id: string,
  store: ComponentStore,
  routeKey: string,
  diagnostics: OpenAPIDiagnostic[],
): ParameterRoot | undefined {
  const reference = store.reference(id, 'input', routeKey);

  if (!reference.ok || reference.raw === undefined) {
    return undefined;
  }

  const identity: ParameterIdentity = { schemaId: id, io: 'input', routeKey };
  const resolved = resolveEffectiveSchema(reference.raw, reference.raw, identity, [], diagnostics);

  if (resolved === undefined) {
    return undefined;
  }
  if (!checkRootSchema(resolved.schema, identity, resolved.pointerTokens, diagnostics)) {
    return undefined;
  }

  return {
    componentName: reference.name,
    pointerTokens: resolved.pointerTokens,
    raw: reference.raw,
    schema: resolved.schema,
  };
}

function checkParameterProperty(
  property: unknown,
  root: ParameterRoot,
  identity: ParameterIdentity,
  tokens: readonly string[],
  diagnostics: OpenAPIDiagnostic[],
): void {
  const resolved = resolveEffectiveSchema(property, root.raw, identity, tokens, diagnostics);

  if (resolved === undefined) {
    return;
  }

  const { schema, pointerTokens } = resolved;

  if (schema.type !== 'string') {
    diagnostics.push(
      parameterDiagnostic(
        identity,
        pointerTokens,
        `parameter "${tokens[tokens.length - 1]}" must have "type": "string" for OpenAPI (got ${JSON.stringify(schema.type)})`,
      ),
    );
    return;
  }
  for (const key of Object.keys(schema).sort()) {
    if (!PARAM_SCHEMA_KEYS.has(key)) {
      diagnostics.push(
        parameterDiagnostic(
          identity,
          pointerTokens,
          `parameter schema uses unsupported constraint "${key}"`,
        ),
      );
    }
  }
  if (
    schema.enum !== undefined &&
    (!Array.isArray(schema.enum) || schema.enum.some((item) => typeof item !== 'string'))
  ) {
    diagnostics.push(
      parameterDiagnostic(identity, pointerTokens, 'parameter enum values must be strings'),
    );
  }
  if (schema.const !== undefined && typeof schema.const !== 'string') {
    diagnostics.push(
      parameterDiagnostic(identity, pointerTokens, 'parameter const value must be a string'),
    );
  }
}

export type { ParameterIdentity, ParameterRoot };
export { checkParameterProperty, loadParameterRoot, parameterDiagnostic };
