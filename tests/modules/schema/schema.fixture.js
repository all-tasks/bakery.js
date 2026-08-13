// Hand-written fake Standard Schema (v1) validators, used by the schema module's tests instead of
// pulling a real validator library into most test files - see docs.local plan §8 footnote.
// Real `zod` is only used in `zodConformance.test.js` (T12).

function createFixtureSchema({ vendor = 'fixture', version = 1, validate, shape } = {}) {
  return {
    ...shape,
    '~standard': { version, vendor, validate },
  };
}

// Always succeeds; echoes the input back (or `output`, if given) as `value`. Synchronous.
function syncSuccessSchema(output) {
  return createFixtureSchema({
    validate: (value) => ({ value: output === undefined ? value : output }),
  });
}

// Always fails with a single issue carrying a bare PropertyKey path segment.
function syncFailureSchema(message = 'invalid', path = ['field']) {
  return createFixtureSchema({
    validate: () => ({ issues: [{ message, path }] }),
  });
}

// Fails with a `{ key }` object path segment (the other shape the spec allows).
function objectPathFailureSchema(message = 'invalid', key = 'field') {
  return createFixtureSchema({
    validate: () => ({ issues: [{ message, path: [{ key }] }] }),
  });
}

// Succeeds asynchronously (validate returns a Promise).
function asyncSuccessSchema(output) {
  return createFixtureSchema({
    validate: async (value) => ({ value: output === undefined ? value : output }),
  });
}

// Fails asynchronously.
function asyncFailureSchema(message = 'invalid', path = ['field']) {
  return createFixtureSchema({
    validate: async () => ({ issues: [{ message, path }] }),
  });
}

// Vendor with no JSON Schema export capability of its own (shape mimics valibot: top-level
// `type`/`kind` keys that must NOT be duct-typed as "this is already JSON Schema").
function noJsonSchemaExportVendorSchema() {
  return createFixtureSchema({
    vendor: 'valibot',
    shape: { type: 'object', kind: 'schema', expects: 'Object' },
    validate: (value) => ({ value }),
  });
}

// TypeBox-shaped: the schema object *is* JSON Schema, self-described via `~standard.vendor`.
function typeBoxLikeSchema() {
  return createFixtureSchema({
    vendor: 'typebox',
    shape: { type: 'object', properties: { id: { type: 'string' } } },
    validate: (value) => ({ value }),
  });
}

export {
  asyncFailureSchema,
  asyncSuccessSchema,
  createFixtureSchema,
  noJsonSchemaExportVendorSchema,
  objectPathFailureSchema,
  syncFailureSchema,
  syncSuccessSchema,
  typeBoxLikeSchema,
};
