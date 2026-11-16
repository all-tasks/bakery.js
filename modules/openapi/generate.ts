// generateOpenAPI - the orchestration entry point.
//
// Pipeline: validate options (TypeError on wiring mistakes) -> project visible routes -> read each
// route's flat HTTP contract through the shared normalizer -> project parameters/bodies/responses
// -> export only the referenced `(schemaId, direction)` pairs as components -> assemble a
// deterministic OpenAPI 3.1.0 document.
//
// Failure model: every document-addressable problem becomes a diagnostic. If any diagnostic is an
// error the result is `{ ok: false, diagnostics }` - never a partial document that could be
// published by mistake. Warnings (e.g. a path parameter without a declared schema) are returned
// alongside a successful document.

import type { Route } from '#modules/router';
import { type HTTPContract, readContract } from '#modules/schema';

import ComponentStore from './components.js';
import type { NormalizedOptions, RouteLike } from './config.js';
import validateOptions from './config.js';
import { compareText, errorDiagnostic, finalizeDiagnostics, hasErrors } from './diagnostics.js';
import projectParameters from './parameters.js';
import { projectRequestBody, projectResponses } from './responses.js';
import collectRoutes, { type ProjectedRoute } from './routes.js';
import type {
  OpenAPIComponents,
  OpenAPIDocument,
  OpenAPIGenerateOptions,
  OpenAPIGenerateResult,
  OpenAPIOperation,
  OpenAPIPathItem,
} from './types.js';

interface ContractResult {
  contract?: HTTPContract;
  failed: boolean;
  diagnostics: ReturnType<typeof errorDiagnostic>[];
}

/** `readContract()` is typed against Router's `Route`; it only reads `method`, `path`, `meta`. */
function asRoute(route: RouteLike): Route {
  return route as unknown as Route;
}

function readRouteContract(route: ProjectedRoute): ContractResult {
  try {
    return { contract: readContract(asRoute(route.route)), failed: false, diagnostics: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      failed: true,
      diagnostics: [
        errorDiagnostic('ROUTE_CONTRACT_INVALID', message, { routeKey: route.routeKey }),
      ],
    };
  }
}

function buildOperation(
  route: ProjectedRoute,
  contract: HTTPContract,
  store: ComponentStore,
  diagnostics: ContractResult['diagnostics'],
): OpenAPIOperation {
  const meta = route.meta;
  const parameters = projectParameters(contract.request, route.paramNames, store, route.routeKey);

  diagnostics.push(...parameters.diagnostics);

  const requestBody = projectRequestBody(contract.request, store, route.routeKey);
  const responses = projectResponses(contract.responses, store, route.routeKey);

  diagnostics.push(...responses.diagnostics);

  return {
    ...(meta.tags === undefined ? {} : { tags: meta.tags }),
    ...(meta.summary === undefined ? {} : { summary: meta.summary }),
    ...(meta.description === undefined ? {} : { description: meta.description }),
    ...(meta.operationId === undefined ? {} : { operationId: meta.operationId }),
    ...(meta.deprecated === undefined ? {} : { deprecated: meta.deprecated }),
    ...(meta.security === undefined ? {} : { security: meta.security }),
    ...(parameters.parameters.length === 0 ? {} : { parameters: parameters.parameters }),
    ...(requestBody === undefined ? {} : { requestBody }),
    responses: responses.responses,
  };
}

function sortPathItem(pathItem: OpenAPIPathItem): OpenAPIPathItem {
  const entries = Object.entries(pathItem).sort(([left], [right]) => compareText(left, right));

  return Object.fromEntries(entries);
}

function buildComponents(
  options: NormalizedOptions,
  store: ComponentStore,
): OpenAPIComponents | undefined {
  const components: OpenAPIComponents = {};
  const schemas = store.toSchemas();

  if (Object.keys(schemas).length > 0) {
    components.schemas = schemas;
  }
  if (options.securitySchemes !== undefined && Object.keys(options.securitySchemes).length > 0) {
    components.securitySchemes = options.securitySchemes;
  }

  return Object.keys(components).length === 0 ? undefined : components;
}

function buildDocument(
  options: NormalizedOptions,
  pathItems: ReadonlyMap<string, OpenAPIPathItem>,
  store: ComponentStore,
): OpenAPIDocument {
  const paths = Object.fromEntries(
    [...pathItems.entries()]
      .sort(([left], [right]) => compareText(left, right))
      .map(([path, pathItem]) => [path, sortPathItem(pathItem)]),
  );
  const components = buildComponents(options, store);

  return {
    openapi: '3.1.0',
    info: options.info,
    ...(options.servers === undefined ? {} : { servers: options.servers }),
    ...(options.security === undefined ? {} : { security: options.security }),
    paths,
    ...(components === undefined ? {} : { components }),
  };
}

function needsResponsesDiagnostic(route: ProjectedRoute): ReturnType<typeof errorDiagnostic> {
  return errorDiagnostic(
    'ROUTE_MISSING_RESPONSES',
    `route "${route.routeKey}" declares no meta.responses; OpenAPI needs at least one response - declare one or set meta.openapi.hidden`,
    { routeKey: route.routeKey },
  );
}

/** Stable processing order for diagnostics attribution and component creation. */
function sortRoutes(routes: readonly ProjectedRoute[]): ProjectedRoute[] {
  return [...routes].sort((left, right) => compareText(left.routeKey, right.routeKey));
}

function buildPathItems(
  routes: readonly ProjectedRoute[],
  store: ComponentStore,
  diagnostics: ContractResult['diagnostics'],
): Map<string, OpenAPIPathItem> {
  const pathItems = new Map<string, OpenAPIPathItem>();

  for (const route of sortRoutes(routes)) {
    const contractResult = readRouteContract(route);

    diagnostics.push(...contractResult.diagnostics);

    if (contractResult.failed) continue;

    const contract = contractResult.contract;

    if (contract === undefined || Object.keys(contract.responses).length === 0) {
      diagnostics.push(needsResponsesDiagnostic(route));
      continue;
    }

    const pathItem = pathItems.get(route.path) ?? {};

    pathItem[route.method] = buildOperation(route, contract, store, diagnostics);
    pathItems.set(route.path, pathItem);
  }

  return pathItems;
}

/**
 * generateOpenAPI - Projects routes and their flat HTTP contracts into a deterministic OpenAPI
 *                  3.1.0 document. Pure: no handler runs, no server starts, no network is used.
 *
 * @throws {TypeError} When the options themselves are invalid (a wiring mistake, not a document
 *                     problem).
 */
function generateOpenAPI(rawOptions: OpenAPIGenerateOptions): OpenAPIGenerateResult {
  const options = validateOptions(rawOptions);
  const schemeNames = new Set(Object.keys(options.securitySchemes ?? {}));
  const collected = collectRoutes(options.routes, schemeNames);
  const store = new ComponentStore(options.registry);
  const diagnostics = [...collected.diagnostics];
  const pathItems = buildPathItems(collected.routes, store, diagnostics);

  diagnostics.push(...store.diagnostics);

  const finalized = finalizeDiagnostics(diagnostics);

  if (hasErrors(finalized)) {
    return { ok: false, diagnostics: finalized };
  }

  return { ok: true, document: buildDocument(options, pathItems, store), diagnostics: finalized };
}

export default generateOpenAPI;

export { generateOpenAPI };
