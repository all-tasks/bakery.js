// Public types of the OpenAPI 3.1 document generator. The generator itself is a pure projection:
// router routes + `meta.request`/`meta.responses` (via `readContract()`) + strict directional JSON
// Schema export (via `SchemaRegistry#toJSONSchema(id, { io, target })`) -> a JSON document. No
// handler runs, no server starts, no network is touched.
//
// The document types intentionally mirror only the slice of OpenAPI 3.1.0 this version emits. They
// are structural (plain JSON values), so callers can `JSON.stringify` the result directly and a
// test can compare snapshots without depending on this module's internals.

import type { Route } from '#modules/router';
import type { JSONSchemaIO, JSONSchemaValue, SchemaRegistry } from '#modules/schema';

/** HTTP methods OpenAPI 3.1 defines a fixed field for; `ALL` and extensions are not supported. */
type OpenAPIHTTPMethod = 'delete' | 'get' | 'head' | 'options' | 'patch' | 'post' | 'put' | 'trace';

/** `x-` keys are the only extension point OpenAPI allows; passed through untouched. */
type OpenAPIExtensions = Record<`x-${string}`, unknown>;

interface OpenAPIContact extends OpenAPIExtensions {
  name?: string;
  url?: string;
  email?: string;
}

interface OpenAPILicense extends OpenAPIExtensions {
  name: string;
  url?: string;
  identifier?: string;
}

interface OpenAPIInfo extends OpenAPIExtensions {
  title: string;
  version: string;
  description?: string;
  termsOfService?: string;
  contact?: OpenAPIContact;
  license?: OpenAPILicense;
}

interface OpenAPIServerVariable extends OpenAPIExtensions {
  default: string;
  enum?: string[];
  description?: string;
}

interface OpenAPIServer extends OpenAPIExtensions {
  url: string;
  description?: string;
  variables?: Record<string, OpenAPIServerVariable>;
}

interface OpenAPISecuritySchemeBase extends OpenAPIExtensions {
  description?: string;
}

interface OpenAPIApiKeySecurityScheme extends OpenAPISecuritySchemeBase {
  type: 'apiKey';
  name: string;
  in: 'query' | 'header' | 'cookie';
}

interface OpenAPIHttpSecurityScheme extends OpenAPISecuritySchemeBase {
  type: 'http';
  scheme: string;
  bearerFormat?: string;
}

interface OpenAPIOAuth2SecurityScheme extends OpenAPISecuritySchemeBase {
  type: 'oauth2';
  flows: Record<string, unknown>;
}

interface OpenAPIOpenIdConnectSecurityScheme extends OpenAPISecuritySchemeBase {
  type: 'openIdConnect';
  openIdConnectUrl: string;
}

type OpenAPISecurityScheme =
  | OpenAPIApiKeySecurityScheme
  | OpenAPIHttpSecurityScheme
  | OpenAPIOAuth2SecurityScheme
  | OpenAPIOpenIdConnectSecurityScheme;

/** `{ schemeName: scopes }`; an empty array means "no scopes" for apiKey/http schemes. */
type OpenAPISecurityRequirement = Record<string, string[]>;

interface OpenAPIParameter {
  name: string;
  in: 'path' | 'query';
  required: boolean;
  schema: JSONSchemaValue;
}

interface OpenAPIRequestBody {
  required?: boolean;
  content: Record<string, { schema: JSONSchemaValue }>;
}

interface OpenAPIResponse {
  description: string;
  content?: Record<string, { schema?: JSONSchemaValue }>;
}

interface OpenAPIOperation {
  tags?: string[];
  summary?: string;
  description?: string;
  operationId?: string;
  deprecated?: boolean;
  security?: OpenAPISecurityRequirement[];
  parameters?: OpenAPIParameter[];
  requestBody?: OpenAPIRequestBody;
  responses: Record<string, OpenAPIResponse>;
}

interface OpenAPIPathItem {
  delete?: OpenAPIOperation;
  get?: OpenAPIOperation;
  head?: OpenAPIOperation;
  options?: OpenAPIOperation;
  patch?: OpenAPIOperation;
  post?: OpenAPIOperation;
  put?: OpenAPIOperation;
  trace?: OpenAPIOperation;
}

interface OpenAPIComponents {
  schemas?: Record<string, JSONSchemaValue>;
  securitySchemes?: Record<string, OpenAPISecurityScheme>;
}

interface OpenAPIDocument {
  openapi: '3.1.0';
  info: OpenAPIInfo;
  servers?: OpenAPIServer[];
  security?: OpenAPISecurityRequirement[];
  paths: Record<string, OpenAPIPathItem>;
  components?: OpenAPIComponents;
}

/**
 * Stable diagnostic codes. A code is part of the public contract (CI and tooling match on it), so
 * adding a code is a feature and renaming one is a breaking change. Every code below is emitted by
 * at least one test.
 */
type OpenAPIDiagnosticCode =
  | 'ROUTE_ALL_METHOD_UNSUPPORTED'
  | 'ROUTE_METHOD_UNSUPPORTED'
  | 'ROUTE_WILDCARD_UNSUPPORTED'
  | 'ROUTE_PATH_INVALID'
  | 'ROUTE_DUPLICATE_PATH'
  | 'ROUTE_TEMPLATE_CONFLICT'
  | 'ROUTE_DUPLICATE_OPERATION_ID'
  | 'ROUTE_MISSING_RESPONSES'
  | 'ROUTE_CONTRACT_INVALID'
  | 'ROUTE_META_OPENAPI_INVALID'
  | 'ROUTE_SECURITY_UNKNOWN_SCHEME'
  | 'PATH_SCHEMA_MISSING'
  | 'PARAM_SCHEMA_UNSUPPORTED'
  | 'PARAM_REQUIRED_UNKNOWN'
  | 'RESPONSE_BODY_NOT_ALLOWED'
  | 'SCHEMA_NOT_REGISTERED'
  | 'SCHEMA_EXPORT_FAILED'
  | 'SCHEMA_SHAPE_INVALID'
  | 'SCHEMA_REF_EXTERNAL'
  | 'SCHEMA_REF_ANCHOR'
  | 'SCHEMA_REF_UNRESOLVED'
  | 'SCHEMA_ID_UNSUPPORTED'
  | 'SCHEMA_ANCHOR_UNSUPPORTED'
  | 'SCHEMA_DYNAMIC_REF_UNSUPPORTED'
  | 'SCHEMA_VOCABULARY_UNSUPPORTED';

type OpenAPIDiagnosticSeverity = 'error' | 'warning';

interface OpenAPIDiagnostic {
  code: OpenAPIDiagnosticCode;
  severity: OpenAPIDiagnosticSeverity;
  message: string;
  /** Registry identity of the route: `METHOD:/full/path` (exactly `Route.path`). */
  routeKey?: string;
  schemaId?: string;
  io?: JSONSchemaIO;
  /** RFC 6901 JSON Pointer into the exported schema resource. */
  pointer?: string;
}

interface OpenAPIGenerateOptions {
  /** `router.getAllRoutes('array')` - the full path (including router prefix) is already in `path`. */
  routes: readonly Route[];
  registry: SchemaRegistry;
  info: OpenAPIInfo;
  servers?: readonly OpenAPIServer[];
  securitySchemes?: Readonly<Record<string, OpenAPISecurityScheme>>;
  /** Document-level default security; operation `meta.openapi.security` overrides it per route. */
  security?: readonly OpenAPISecurityRequirement[];
}

type OpenAPIGenerateResult =
  | { ok: true; document: OpenAPIDocument; diagnostics: OpenAPIDiagnostic[] }
  | { ok: false; diagnostics: OpenAPIDiagnostic[] };

export type {
  OpenAPIApiKeySecurityScheme,
  OpenAPIComponents,
  OpenAPIContact,
  OpenAPIDiagnostic,
  OpenAPIDiagnosticCode,
  OpenAPIDiagnosticSeverity,
  OpenAPIDocument,
  OpenAPIExtensions,
  OpenAPIGenerateOptions,
  OpenAPIGenerateResult,
  OpenAPIHTTPMethod,
  OpenAPIHttpSecurityScheme,
  OpenAPIInfo,
  OpenAPILicense,
  OpenAPIOAuth2SecurityScheme,
  OpenAPIOpenIdConnectSecurityScheme,
  OpenAPIOperation,
  OpenAPIParameter,
  OpenAPIPathItem,
  OpenAPIRequestBody,
  OpenAPIResponse,
  OpenAPISecurityRequirement,
  OpenAPISecurityScheme,
  OpenAPIServer,
  OpenAPIServerVariable,
};
