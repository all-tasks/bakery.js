// Public barrel of the OpenAPI module. Import through the `#modules/openapi` subpath alias; the
// generator depends on `#modules/router` (route view) and `#modules/schema` (contract normalizer +
// strict JSON Schema export) and on nothing else in the framework.

import generateOpenAPI from './generate.js';

export default generateOpenAPI;

export type {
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
  OpenAPIInfo,
  OpenAPILicense,
  OpenAPIOperation,
  OpenAPIParameter,
  OpenAPIPathItem,
  OpenAPIRequestBody,
  OpenAPIResponse,
  OpenAPISecurityRequirement,
  OpenAPISecurityScheme,
  OpenAPIServer,
  OpenAPIServerVariable,
} from './types.js';
export { generateOpenAPI };
