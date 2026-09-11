import type { ResourceBundleV1, ResourceDefinitionV1 } from './types.js';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SCHEMA_URI = 'https://json-schema.org/draft/2020-12/schema';
const ALLOWED_KEYWORDS = new Set([
  '$defs',
  '$ref',
  '$schema',
  'additionalProperties',
  'const',
  'enum',
  'format',
  'items',
  'maxLength',
  'maximum',
  'minLength',
  'minimum',
  'pattern',
  'properties',
  'required',
  'type',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateSchema(schema: unknown, root: boolean): void {
  if (!isRecord(schema)) {
    throw new TypeError('schema must be an object');
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
  Object.entries(schema).forEach(([key, value]) => {
    if (!ALLOWED_KEYWORDS.has(key)) {
      throw new TypeError(`unsupported JSON Schema keyword "${key}"`);
    }
    if (key === '$schema' && (!root || value !== SCHEMA_URI)) {
      throw new TypeError(`schema.$schema must equal "${SCHEMA_URI}"`);
    }
    if (key === '$ref' && (typeof value !== 'string' || !value.startsWith('#/$defs/'))) {
      throw new TypeError('schema.$ref must be a local #/$defs reference');
    }
    if (key === 'properties' || key === '$defs') {
      if (!isRecord(value)) {
        throw new TypeError(`schema.${key} must be an object`);
      }
      Object.values(value).forEach((child) => {
        validateSchema(child, false);
      });
    }
    if (key === 'items') {
      validateSchema(value, false);
    }
  });

  if (root && schema.$schema !== SCHEMA_URI) {
    throw new TypeError(`schema.$schema must equal "${SCHEMA_URI}"`);
  }
}

function validateResource(resource: ResourceDefinitionV1): void {
  if (!isRecord(resource) || resource.version !== 1) {
    throw new TypeError('resource.version must equal 1');
  }
  if (typeof resource.id !== 'string' || !ID_PATTERN.test(resource.id)) {
    throw new TypeError(
      'resource.id must be a non-empty string matching /^[A-Za-z0-9][A-Za-z0-9._-]*$/',
    );
  }
  if (typeof resource.name !== 'string' || resource.name.length === 0) {
    throw new TypeError('resource.name must be a non-empty string');
  }

  validateSchema(resource.schema, true);
}

function schemaHasPointer(schema: Record<string, unknown>, pointer: string): boolean {
  if (!pointer.startsWith('/')) return false;

  return pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
    .every((segment) => {
      const properties = schema.properties;
      if (!isRecord(properties) || !isRecord(properties[segment])) return false;
      schema = properties[segment];
      return true;
    });
}

function validateRelations(resources: ReadonlyArray<ResourceDefinitionV1>): void {
  const byId = new Map(resources.map((resource) => [resource.id, resource]));

  resources.forEach((resource) => {
    resource.relations?.forEach((relation) => {
      const target = byId.get(relation.target.resourceId);
      if (target === undefined || !schemaHasPointer(target.schema, relation.target.field)) {
        throw new Error(
          `relation "${relation.name}" targets an unknown field "${relation.target.resourceId}#${relation.target.field}"`,
        );
      }
      if (!schemaHasPointer(resource.schema, relation.from)) {
        throw new Error(
          `relation "${relation.name}" uses an unknown field "${resource.id}#${relation.from}"`,
        );
      }
    });
  });
}

function validateBundle(bundle: ResourceBundleV1): void {
  if (!isRecord(bundle) || bundle.version !== 1 || !Array.isArray(bundle.resources)) {
    throw new TypeError('bundle must be a version 1 object with a resources array');
  }

  const ids = new Set<string>();
  bundle.resources.forEach((resource) => {
    validateResource(resource);
    if (ids.has(resource.id)) {
      throw new Error(`resource "${resource.id}" appears more than once in the bundle`);
    }
    ids.add(resource.id);
  });
  validateRelations(bundle.resources);
}

export { validateBundle, validateResource };
