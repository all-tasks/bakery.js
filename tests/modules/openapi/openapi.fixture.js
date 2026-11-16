// Shared fixtures for the OpenAPI generator tests: one real Zod-backed SchemaRegistry, a small
// document invariant checker (an independent, dependency-free stand-in for an OpenAPI 3.1
// validator - the task forbids adding a runtime dependency and `package.json` is outside this
// task's write scope), and a few route builders.

import { expect } from 'vitest';
import { z } from 'zod';

import { SchemaRegistry } from '#modules/schema';

function createRegistry() {
  const node = z.object({
    name: z.string(),
    get children() {
      return z.array(node);
    },
  });

  return new SchemaRegistry()
    .register('user.id', z.object({ id: z.uuid() }))
    .register('user.create', z.object({ name: z.string().min(1), email: z.email() }))
    .register('user.view', z.object({ id: z.uuid(), name: z.string() }))
    .register('list.query', z.object({ page: z.string().optional(), q: z.string().optional() }))
    .register('error', z.object({ message: z.string() }))
    .register('node', node)
    .register('tree', z.object({ root: node }));
}

const DATA_KEYS = new Set(['examples', 'default', 'const', 'enum']);

function collectRefs(value, refs = []) {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectRefs(item, refs);
    }
    return refs;
  }
  if (typeof value !== 'object' || value === null) {
    return refs;
  }

  for (const [key, child] of Object.entries(value)) {
    if (key === '$ref' && typeof child === 'string') {
      refs.push(child);
    } else if (!DATA_KEYS.has(key)) {
      collectRefs(child, refs);
    }
  }

  return refs;
}

/** Resolves an RFC 6901 JSON Pointer URI fragment against the document; undefined when missing. */
function resolveRef(document, ref) {
  if (!ref.startsWith('#')) return undefined;

  const fragment = decodeURIComponent(ref.slice(1));

  if (!fragment.startsWith('/')) return undefined;

  const tokens = fragment
    .slice(1)
    .split('/')
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));

  return tokens.reduce((current, token) => {
    if (Array.isArray(current)) {
      return current[Number(token)];
    }
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }

    return current[token];
  }, document);
}

/** Asserts the structural properties every generated document must satisfy. */
function assertDocumentInvariants(document) {
  expect(document.openapi).toBe('3.1.0');
  expect(typeof document.info.title).toBe('string');
  expect(typeof document.info.version).toBe('string');
  expect(typeof document.paths).toBe('object');

  for (const [path, pathItem] of Object.entries(document.paths)) {
    expect(path.startsWith('/'), `path "${path}" must start with "/"`).toBe(true);
    expect(path.includes('//'), `path "${path}" must not contain "//"`).toBe(false);

    const templateNames = [...path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]);

    for (const [method, operation] of Object.entries(pathItem)) {
      const pathParameters = (operation.parameters ?? []).filter(
        ({ in: where }) => where === 'path',
      );
      const names = pathParameters.map((parameter) => parameter.name);

      expect(new Set(names).size, `duplicate path parameters under ${method} ${path}`).toBe(
        names.length,
      );
      expect(names.sort(), `${method} ${path} path parameters`).toEqual(templateNames.sort());

      for (const parameter of pathParameters) {
        expect(parameter.required).toBe(true);
      }

      const statuses = Object.keys(operation.responses ?? {});

      expect(statuses.length, `${method} ${path} needs at least one response`).toBeGreaterThan(0);

      for (const status of statuses) {
        expect(
          status === 'default' || /^[1-5][0-9]{2}$/.test(status),
          `invalid response status "${status}"`,
        ).toBe(true);
        expect(typeof operation.responses[status].description).toBe('string');
        expect(operation.responses[status].description.length).toBeGreaterThan(0);
      }
    }
  }

  for (const ref of collectRefs(document)) {
    expect(ref.startsWith('#/'), `"${ref}" is not a local reference`).toBe(true);

    const target = resolveRef(document, ref);

    expect(target, `"${ref}" does not resolve inside the document`).toBeDefined();
    expect(['boolean', 'object'], `"${ref}" does not point at a schema`).toContain(typeof target);
  }

  const serialized = JSON.stringify(document);

  expect(serialized).not.toContain('undefined');
  expect(JSON.parse(serialized)).toEqual(document);
}

/** Asserts the keys of a plain record are in code-unit (ASCII) order. */
function expectSortedKeys(record) {
  const keys = Object.keys(record);
  const sorted = [...keys].sort();

  expect(keys).toEqual(sorted);
}

function fakeRoute(method, path, meta) {
  return { method, path, meta };
}

export {
  assertDocumentInvariants,
  collectRefs,
  createRegistry,
  expectSortedKeys,
  fakeRoute,
  resolveRef,
};
