// Route projection: turn the router's internal route identity (`METHOD:/prefix/path`, where `:id`
// is a parameter) into an OpenAPI path item (`/prefix/path`, where `{id}` is a path parameter), and
// read the descriptive `meta.openapi` namespace. This stage deliberately does not read request or
// response contracts - that is `generate.ts`'s job through `readContract()`.
//
// Unsupported route shapes fail loudly instead of being guessed: `ALL`, wildcards, unknown methods,
// duplicate identities and equivalent templates (`/users/:id` vs `/users/:name`) all become hard
// diagnostics. A route is skipped only when it is explicitly `meta.openapi.hidden`.

import type { RouteLike } from './config.js';
import { errorDiagnostic } from './diagnostics.js';
import type { OperationMeta } from './routesMeta.js';
import { readOperationMeta } from './routesMeta.js';
import type { OpenAPIDiagnostic, OpenAPIDiagnosticCode, OpenAPIHTTPMethod } from './types.js';

interface ProjectedRoute {
  route: RouteLike;
  /** Stable route identity: exactly `Route.path` (`METHOD:/path/:param`). */
  routeKey: string;
  method: OpenAPIHTTPMethod;
  /** OpenAPI path with `{param}` placeholders and the router prefix already included. */
  path: string;
  paramNames: string[];
  /** Path shape with parameter names erased, used to detect equivalent templates. */
  templateShape: string;
  meta: OperationMeta;
}

type ProjectionResult =
  | {
      ok: true;
      method: OpenAPIHTTPMethod;
      path: string;
      paramNames: string[];
      templateShape: string;
    }
  | { ok: false; code: OpenAPIDiagnosticCode; message: string };

const SUPPORTED_METHODS: ReadonlySet<string> = new Set([
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
]);
const PARAM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const LITERAL_SEGMENT_PATTERN = /^[A-Za-z0-9_.~-]+$/;

function isSupportedMethod(value: string): value is OpenAPIHTTPMethod {
  return SUPPORTED_METHODS.has(value);
}

function failure(code: OpenAPIDiagnosticCode, message: string): ProjectionResult {
  return { ok: false, code, message };
}

function projectPath(route: RouteLike): ProjectionResult {
  const method = route.method.toLowerCase();

  if (method === 'all') {
    return failure(
      'ROUTE_ALL_METHOD_UNSUPPORTED',
      `route "${route.path}" uses ALL; OpenAPI has no ALL operation - declare concrete methods or set meta.openapi.hidden`,
    );
  }
  if (!isSupportedMethod(method)) {
    return failure(
      'ROUTE_METHOD_UNSUPPORTED',
      `route "${route.path}" uses unsupported method "${route.method}"`,
    );
  }

  const prefix = `${route.method}:`;

  if (!route.path.startsWith(prefix)) {
    return failure('ROUTE_PATH_INVALID', `route path "${route.path}" must start with "${prefix}"`);
  }

  const pathPart = route.path.slice(prefix.length);

  if (!pathPart.startsWith('/')) {
    return failure(
      'ROUTE_PATH_INVALID',
      `route path "${route.path}" must be absolute after the method prefix`,
    );
  }

  return projectSegments(route, method, pathPart === '/' ? [] : pathPart.slice(1).split('/'));
}

function projectSegments(
  route: RouteLike,
  method: OpenAPIHTTPMethod,
  segments: readonly string[],
): ProjectionResult {
  const tokens: string[] = [];
  const shapeTokens: string[] = [];
  const paramNames: string[] = [];
  const seenParams = new Set<string>();

  for (const segment of segments) {
    if (segment === '') {
      return failure(
        'ROUTE_PATH_INVALID',
        `route "${route.path}" has an empty path segment (trailing or doubled slash)`,
      );
    }
    if (segment === '*') {
      return failure(
        'ROUTE_WILDCARD_UNSUPPORTED',
        `route "${route.path}" contains a wildcard segment; OpenAPI cannot express a multi-segment wildcard as one path parameter`,
      );
    }
    if (!segment.startsWith(':')) {
      if (!LITERAL_SEGMENT_PATTERN.test(segment)) {
        return failure(
          'ROUTE_PATH_INVALID',
          `route "${route.path}" has a literal segment "${segment}" that cannot be an OpenAPI path segment`,
        );
      }
      tokens.push(segment);
      shapeTokens.push(segment);
      continue;
    }

    const name = segment.slice(1);

    if (!PARAM_NAME_PATTERN.test(name)) {
      return failure(
        'ROUTE_PATH_INVALID',
        `route "${route.path}" parameter ":${name}" is not a supported ASCII parameter name`,
      );
    }
    if (seenParams.has(name)) {
      return failure(
        'ROUTE_PATH_INVALID',
        `route "${route.path}" declares parameter ":${name}" more than once`,
      );
    }
    seenParams.add(name);
    paramNames.push(name);
    tokens.push(`{${name}}`);
    shapeTokens.push('{}');
  }

  return {
    ok: true,
    method,
    path: `/${tokens.join('/')}`,
    paramNames,
    templateShape: `/${shapeTokens.join('/')}`,
  };
}

function findConflicts(
  projected: readonly ProjectedRoute[],
  diagnostics: OpenAPIDiagnostic[],
): void {
  const duplicates = new Map<string, ProjectedRoute>();
  const templates = new Map<string, ProjectedRoute>();

  for (const current of projected) {
    const identity = `${current.method} ${current.path}`;
    const duplicate = duplicates.get(identity);

    if (duplicate !== undefined) {
      diagnostics.push(
        errorDiagnostic(
          'ROUTE_DUPLICATE_PATH',
          `duplicate route "${current.routeKey}" (already declared by "${duplicate.routeKey}")`,
          { routeKey: current.routeKey },
        ),
      );
    } else {
      duplicates.set(identity, current);
    }

    const equivalent = templates.get(current.templateShape);

    if (equivalent === undefined) {
      templates.set(current.templateShape, current);
    } else if (equivalent.paramNames.join('\u0000') !== current.paramNames.join('\u0000')) {
      diagnostics.push(
        errorDiagnostic(
          'ROUTE_TEMPLATE_CONFLICT',
          `route "${current.routeKey}" is equivalent to "${equivalent.routeKey}" but uses different parameter names; OpenAPI path templates are identified by shape, so rename one route's parameters`,
          { routeKey: current.routeKey },
        ),
      );
    }
  }
}

function findDuplicateOperationIds(
  projected: readonly ProjectedRoute[],
  diagnostics: OpenAPIDiagnostic[],
): void {
  const seen = new Map<string, string>();

  for (const current of projected) {
    const operationId = current.meta.operationId;

    if (operationId === undefined) continue;

    const first = seen.get(operationId);

    if (first === undefined) {
      seen.set(operationId, current.routeKey);
    } else {
      diagnostics.push(
        errorDiagnostic(
          'ROUTE_DUPLICATE_OPERATION_ID',
          `duplicate operationId "${operationId}" (already used by "${first}")`,
          { routeKey: current.routeKey },
        ),
      );
    }
  }
}

/** Collects visible routes with their projected paths and descriptive metadata. */
function collectRoutes(
  routes: readonly RouteLike[],
  schemeNames: ReadonlySet<string>,
): { routes: ProjectedRoute[]; diagnostics: OpenAPIDiagnostic[] } {
  const diagnostics: OpenAPIDiagnostic[] = [];
  const projected: ProjectedRoute[] = [];

  for (const route of routes) {
    const routeKey = route.path;
    const metaResult = readOperationMeta(route.meta, routeKey, schemeNames);

    diagnostics.push(...metaResult.diagnostics);

    if (metaResult.hidden) continue;

    const projection = projectPath(route);

    if (!projection.ok) {
      diagnostics.push(errorDiagnostic(projection.code, projection.message, { routeKey }));
      continue;
    }

    projected.push({
      route,
      routeKey,
      method: projection.method,
      path: projection.path,
      paramNames: projection.paramNames,
      templateShape: projection.templateShape,
      meta: metaResult.meta,
    });
  }

  findConflicts(projected, diagnostics);
  findDuplicateOperationIds(projected, diagnostics);

  return { routes: projected, diagnostics };
}

export default collectRoutes;

export type { OperationMeta, ProjectedRoute, ProjectionResult };
