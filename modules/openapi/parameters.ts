// Parameter projection: `meta.request.params` / `meta.request.query` -> OpenAPI Parameter Objects.
//
// This is deliberately a narrow subset (P1103 §8.3). OpenAPI path/query parameters are flat
// scalars, while the runtime validator accepts JavaScript values produced by the request parser, so
// only explicitly string-typed properties with simple string constraints are projected. Anything the
// document cannot state faithfully - arrays, nested objects, numeric/boolean schemas, unions, or
// cross-field constraints such as `additionalProperties: false` - becomes a hard diagnostic instead
// of a silently dropped constraint.
//
// Parameters reference their resource component's property sub-schema
// (`#/components/schemas/input.list.query/properties/page`) instead of inlining a copy, so local
// `$defs` references keep resolving and the component stays the single definition.
//
// Interpretation of the exported schema (root `$ref` chains, unsupported keywords, string-only
// properties) lives in `parameterSchema.ts`; this file only builds Parameter Objects.

import type { HTTPRequestContract, JSONSchemaValue } from '#modules/schema';

import type ComponentStore from './components.js';
import { errorDiagnostic, warningDiagnostic } from './diagnostics.js';
import { encodeFragmentToken, escapePointerToken, isPlainRecord } from './guards.js';
import {
  checkParameterProperty,
  loadParameterRoot,
  type ParameterIdentity,
  type ParameterRoot,
  parameterDiagnostic,
} from './parameterSchema.js';
import type { OpenAPIDiagnostic, OpenAPIParameter } from './types.js';

const MISSING_PATH_SCHEMA = 'PATH_SCHEMA_MISSING';

function escapePointerUri(token: string): string {
  return encodeFragmentToken(escapePointerToken(token));
}

function componentPointer(componentName: string, tokens: readonly string[]): string {
  const suffix = tokens.map((token) => `/${escapePointerUri(token)}`).join('');

  return `#/components/schemas/${componentName}${suffix}`;
}

function readPropertyMap(root: ParameterRoot): Record<string, unknown> {
  return isPlainRecord(root.schema.properties) ? root.schema.properties : {};
}

function readRequiredNames(root: ParameterRoot): string[] {
  const required = root.schema.required;

  return Array.isArray(required) ? required.filter((name) => typeof name === 'string') : [];
}

function checkRequiredNames(
  root: ParameterRoot,
  declared: Record<string, unknown>,
  identity: ParameterIdentity,
  diagnostics: OpenAPIDiagnostic[],
): void {
  for (const name of readRequiredNames(root).sort()) {
    if (!Object.hasOwn(declared, name)) {
      diagnostics.push(
        errorDiagnostic('PARAM_REQUIRED_UNKNOWN', `required parameter "${name}" is not declared`, {
          routeKey: identity.routeKey,
          schemaId: identity.schemaId,
          io: identity.io,
        }),
      );
    }
  }
}

function propertySchema(root: ParameterRoot, name: string): JSONSchemaValue {
  const tokens = [...root.pointerTokens, 'properties', name];

  return { $ref: componentPointer(root.componentName, tokens) };
}

function projectPathParameters(
  pathParams: readonly string[],
  root: ParameterRoot | undefined,
  identity: ParameterIdentity,
  diagnostics: OpenAPIDiagnostic[],
): OpenAPIParameter[] {
  const declared = root === undefined ? {} : readPropertyMap(root);
  const parameters: OpenAPIParameter[] = [];

  if (root !== undefined) {
    checkRequiredNames(root, declared, identity, diagnostics);
    for (const name of Object.keys(declared).sort()) {
      if (!pathParams.includes(name)) {
        diagnostics.push(
          parameterDiagnostic(
            identity,
            ['properties', name],
            `params schema declares "${name}", which is not a path parameter of this route`,
          ),
        );
      }
    }
  }

  for (const name of pathParams) {
    if (root !== undefined && Object.hasOwn(declared, name)) {
      checkParameterProperty(declared[name], root, identity, ['properties', name], diagnostics);
      parameters.push({ name, in: 'path', required: true, schema: propertySchema(root, name) });
      continue;
    }

    diagnostics.push(
      warningDiagnostic(
        MISSING_PATH_SCHEMA,
        `path parameter "${name}" has no schema; documented as an unconstrained string`,
        { routeKey: identity.routeKey },
      ),
    );
    parameters.push({ name, in: 'path', required: true, schema: { type: 'string' } });
  }

  return parameters;
}

function projectQueryParameters(
  root: ParameterRoot,
  identity: ParameterIdentity,
  diagnostics: OpenAPIDiagnostic[],
): OpenAPIParameter[] {
  const declared = readPropertyMap(root);
  const requiredNames = new Set(readRequiredNames(root));
  const parameters: OpenAPIParameter[] = [];

  checkRequiredNames(root, declared, identity, diagnostics);

  for (const name of Object.keys(declared).sort()) {
    checkParameterProperty(declared[name], root, identity, ['properties', name], diagnostics);
    parameters.push({
      name,
      in: 'query',
      required: requiredNames.has(name),
      schema: propertySchema(root, name),
    });
  }

  return parameters;
}

/**
 * projectParameters - Projects `meta.request.params`/`meta.request.query` into OpenAPI Parameter
 *                    Objects. Path parameters always come first (in template order), query
 *                    parameters follow ASCII-sorted by name.
 */
function projectParameters(
  request: HTTPRequestContract | undefined,
  pathParams: readonly string[],
  store: ComponentStore,
  routeKey: string,
): { parameters: OpenAPIParameter[]; diagnostics: OpenAPIDiagnostic[] } {
  const diagnostics: OpenAPIDiagnostic[] = [];
  const parameters: OpenAPIParameter[] = [];
  const paramsId = request?.params;
  const queryId = request?.query;
  const paramsIdentity: ParameterIdentity = { schemaId: paramsId ?? '', io: 'input', routeKey };

  if (paramsId !== undefined) {
    const root = loadParameterRoot(paramsId, store, routeKey, diagnostics);

    parameters.push(...projectPathParameters(pathParams, root, paramsIdentity, diagnostics));
  } else {
    for (const name of pathParams) {
      diagnostics.push(
        warningDiagnostic(
          MISSING_PATH_SCHEMA,
          `path parameter "${name}" has no schema; documented as an unconstrained string`,
          { routeKey },
        ),
      );
      parameters.push({ name, in: 'path', required: true, schema: { type: 'string' } });
    }
  }

  if (queryId !== undefined) {
    const queryRoot = loadParameterRoot(queryId, store, routeKey, diagnostics);

    if (queryRoot !== undefined) {
      parameters.push(
        ...projectQueryParameters(
          queryRoot,
          { schemaId: queryId, io: 'input', routeKey },
          diagnostics,
        ),
      );
    }
  }

  return { parameters, diagnostics };
}

export default projectParameters;

export type { ParameterIdentity, ParameterRoot };
