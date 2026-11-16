// `meta.openapi` reading and validation. The OpenAPI namespace is descriptive only
// (operationId/summary/description/tags/deprecated/hidden/security); unknown keys and wrong field
// types are hard diagnostics rather than silently ignored documentation. A hidden route is skipped
// after this stage has validated its own flag, so `hidden: true` cannot smuggle a malformed
// declaration past the generator.

import { parseSecurityRequirements } from './config.js';
import { errorDiagnostic } from './diagnostics.js';
import { isPlainRecord, isStringArray } from './guards.js';
import type { OpenAPIDiagnostic, OpenAPISecurityRequirement } from './types.js';

interface OperationMeta {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  deprecated?: boolean;
  hidden?: boolean;
  security?: OpenAPISecurityRequirement[];
}

interface MetaResult {
  meta: OperationMeta;
  hidden: boolean;
  diagnostics: OpenAPIDiagnostic[];
}

const META_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'summary',
  'description',
  'tags',
  'deprecated',
  'hidden',
  'security',
]);

function invalidMeta(routeKey: string, message: string): OpenAPIDiagnostic {
  return errorDiagnostic('ROUTE_META_OPENAPI_INVALID', message, { routeKey });
}

function readMetaString(
  value: unknown,
  key: string,
  routeKey: string,
  diagnostics: OpenAPIDiagnostic[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') {
    diagnostics.push(invalidMeta(routeKey, `meta.openapi.${key} must be a non-empty string`));
    return undefined;
  }

  return value;
}

function readMetaBoolean(
  value: unknown,
  key: string,
  routeKey: string,
  diagnostics: OpenAPIDiagnostic[],
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    diagnostics.push(invalidMeta(routeKey, `meta.openapi.${key} must be a boolean`));
    return undefined;
  }

  return value;
}

function readMetaTags(
  value: unknown,
  routeKey: string,
  diagnostics: OpenAPIDiagnostic[],
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!isStringArray(value) || value.some((tag) => tag === '')) {
    diagnostics.push(
      invalidMeta(routeKey, 'meta.openapi.tags must be an array of non-empty strings'),
    );
    return undefined;
  }

  return [...value];
}

function readMetaSecurity(
  value: unknown,
  routeKey: string,
  schemeNames: ReadonlySet<string>,
  diagnostics: OpenAPIDiagnostic[],
): OpenAPISecurityRequirement[] | undefined {
  if (value === undefined) return undefined;

  const parsed = parseSecurityRequirements(value);

  if (!parsed.ok) {
    diagnostics.push(invalidMeta(routeKey, `meta.openapi.security ${parsed.reason}`));
    return undefined;
  }

  for (const requirement of parsed.value) {
    for (const name of Object.keys(requirement)) {
      if (!schemeNames.has(name)) {
        diagnostics.push(
          errorDiagnostic(
            'ROUTE_SECURITY_UNKNOWN_SCHEME',
            `meta.openapi.security references undeclared scheme "${name}"`,
            { routeKey },
          ),
        );
      }
    }
  }

  return parsed.value;
}

function readOperationMeta(
  rawMeta: unknown,
  routeKey: string,
  schemeNames: ReadonlySet<string>,
): MetaResult {
  const diagnostics: OpenAPIDiagnostic[] = [];
  const result: MetaResult = { meta: {}, hidden: false, diagnostics };

  if (rawMeta === undefined) return result;
  if (!isPlainRecord(rawMeta)) {
    diagnostics.push(invalidMeta(routeKey, 'route meta must be an object'));
    return result;
  }

  const raw = rawMeta.openapi;

  if (raw === undefined) return result;
  if (!isPlainRecord(raw)) {
    diagnostics.push(invalidMeta(routeKey, 'meta.openapi must be an object'));
    return result;
  }

  for (const key of Object.keys(raw).sort()) {
    if (!META_KEYS.has(key)) {
      diagnostics.push(invalidMeta(routeKey, `meta.openapi has unknown key "${key}"`));
    }
  }

  const meta = result.meta;

  meta.operationId = readMetaString(raw.operationId, 'operationId', routeKey, diagnostics);
  meta.summary = readMetaString(raw.summary, 'summary', routeKey, diagnostics);
  meta.description = readMetaString(raw.description, 'description', routeKey, diagnostics);
  meta.tags = readMetaTags(raw.tags, routeKey, diagnostics);
  meta.deprecated = readMetaBoolean(raw.deprecated, 'deprecated', routeKey, diagnostics);
  meta.security = readMetaSecurity(raw.security, routeKey, schemeNames, diagnostics);
  result.hidden = readMetaBoolean(raw.hidden, 'hidden', routeKey, diagnostics) === true;

  for (const key of Object.keys(meta) as (keyof OperationMeta)[]) {
    if (meta[key] === undefined) {
      delete meta[key];
    }
  }

  return result;
}

export type { MetaResult, OperationMeta };
export { readOperationMeta };
