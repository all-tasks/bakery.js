// Request body and response projection. Bodies keep the full JSON Schema of their resource (a JSON
// body is not split into parameters), while each media type gets a `$ref` to the matching
// `input.<id>` / `output.<id>` component.
//
// Responses come from `meta.responses`, which the shared contract normalizer has already validated
// (status code, required description, non-empty content). The only OpenAPI-specific rule here is
// that a 204/304 response must not declare a body.

import type {
  HTTPRequestContract,
  HTTPResponseContentEntry,
  HTTPResponsesContract,
  JSONSchemaValue,
} from '#modules/schema';

import type ComponentStore from './components.js';
import { errorDiagnostic } from './diagnostics.js';
import type { OpenAPIDiagnostic, OpenAPIRequestBody, OpenAPIResponse } from './types.js';

const BODYLESS_STATUSES: ReadonlySet<string> = new Set(['204', '304']);

/** Builds `{ $ref: "#/components/schemas/<direction>.<id>" }` and registers the component. */
function schemaReference(
  store: ComponentStore,
  id: string,
  io: 'input' | 'output',
  routeKey: string,
): JSONSchemaValue {
  const reference = store.reference(id, io, routeKey);

  return { $ref: `#/components/schemas/${reference.name}` };
}

function projectRequestBody(
  request: HTTPRequestContract | undefined,
  store: ComponentStore,
  routeKey: string,
): OpenAPIRequestBody | undefined {
  const body = request?.body;

  if (body === undefined) {
    return undefined;
  }

  const content: Record<string, { schema: JSONSchemaValue }> = {};

  for (const mediaType of Object.keys(body.content).sort()) {
    content[mediaType] = {
      schema: schemaReference(store, body.content[mediaType].schema, 'input', routeKey),
    };
  }

  return body.required === true ? { required: true, content } : { content };
}

function projectContent(
  content: Record<string, HTTPResponseContentEntry>,
  store: ComponentStore,
  routeKey: string,
): Record<string, { schema?: JSONSchemaValue }> {
  const projected: Record<string, { schema?: JSONSchemaValue }> = {};

  for (const mediaType of Object.keys(content).sort()) {
    const entry = content[mediaType];

    projected[mediaType] =
      entry.schema === undefined
        ? {}
        : { schema: schemaReference(store, entry.schema, 'output', routeKey) };
  }

  return projected;
}

function projectResponses(
  responses: HTTPResponsesContract,
  store: ComponentStore,
  routeKey: string,
): { responses: Record<string, OpenAPIResponse>; diagnostics: OpenAPIDiagnostic[] } {
  const projected: Record<string, OpenAPIResponse> = {};
  const diagnostics: OpenAPIDiagnostic[] = [];

  for (const status of Object.keys(responses).sort()) {
    const entry = responses[status];
    const response: OpenAPIResponse = { description: entry.description };

    if (entry.content !== undefined) {
      if (BODYLESS_STATUSES.has(status)) {
        diagnostics.push(
          errorDiagnostic(
            'RESPONSE_BODY_NOT_ALLOWED',
            `response "${status}" must not declare content: this status has no response body`,
            { routeKey },
          ),
        );
      } else {
        response.content = projectContent(entry.content, store, routeKey);
      }
    }

    projected[status] = response;
  }

  return { responses: projected, diagnostics };
}

export { projectRequestBody, projectResponses, schemaReference };
