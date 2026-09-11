import type { StandardSchemaV1 } from '../schema/types.js';

function typeMatches(value: unknown, type: unknown): boolean {
  if (type === 'array') return Array.isArray(value);
  if (type === 'null') return value === null;
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  return typeof value === type;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
function validateValue(
  value: unknown,
  schema: Record<string, unknown>,
  path: ReadonlyArray<PropertyKey | StandardSchemaV1.PathSegment>,
): ReadonlyArray<StandardSchemaV1.Issue> {
  const issues: StandardSchemaV1.Issue[] = [];

  if (schema.type !== undefined && !typeMatches(value, schema.type)) {
    return [{ message: `must be ${String(schema.type)}`, path }];
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => Object.is(entry, value))) {
    return [{ message: 'must equal one of the allowed values', path }];
  }
  if (schema.const !== undefined && !Object.is(schema.const, value)) {
    return [{ message: 'must equal the required value', path }];
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      issues.push({ message: `must have at least ${schema.minLength} characters`, path });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      issues.push({ message: `must have at most ${schema.maxLength} characters`, path });
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      issues.push({ message: 'must match the required pattern', path });
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
    const required = schema.required as string[] | undefined;

    required?.forEach((key) => {
      if (!(key in record)) issues.push({ message: 'is required', path: [...path, { key }] });
    });
    Object.entries(properties ?? {}).forEach(([key, child]) => {
      if (key in record) issues.push(...validateValue(record[key], child, [...path, { key }]));
    });
  }

  return issues;
}

function compileSchema(schema: Record<string, unknown>): StandardSchemaV1 {
  return {
    '~standard': {
      version: 1,
      vendor: 'bakery.resources',
      validate(value: unknown) {
        const issues = validateValue(value, schema, []);

        return issues.length ? { issues } : { value };
      },
    },
  };
}

export { compileSchema };
