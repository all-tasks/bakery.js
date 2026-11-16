// Configuration validation for `generateOpenAPI()`. Every problem here is a programmer error in the
// application's setup (a typo'd option, a non-array `routes`, a malformed security scheme), so it
// throws `TypeError` instead of becoming a document diagnostic. Problems that can be attributed to
// one route or one schema are diagnostics instead - see `generate.ts`.
//
// Normalization also fixes output order for `info`, server variables and extension keys, so the
// same configuration object always produces the same JSON key order.

import type { JSONSchemaValue } from '#modules/schema';

import { isPlainRecord } from './guards.js';
import type {
  OpenAPIHttpSecurityScheme,
  OpenAPIInfo,
  OpenAPISecurityRequirement,
  OpenAPISecurityScheme,
  OpenAPIServer,
  OpenAPIServerVariable,
} from './types.js';

/** Structural view of a route; the generator only reads these three public fields. */
interface RouteLike {
  method: string;
  path: string;
  meta?: unknown;
}

/** Structural view of the registry; only the two public methods used by this module. */
interface RegistryLike {
  has(id: string): boolean;
  toJSONSchema(
    id: string,
    options: { io: 'input' | 'output'; target: 'draft-2020-12' },
  ): JSONSchemaValue;
}

interface NormalizedOptions {
  routes: RouteLike[];
  registry: RegistryLike;
  info: OpenAPIInfo;
  servers?: OpenAPIServer[];
  securitySchemes?: Record<string, OpenAPISecurityScheme>;
  security?: OpenAPISecurityRequirement[];
}

const OPTION_KEYS: ReadonlySet<string> = new Set([
  'routes',
  'registry',
  'info',
  'servers',
  'securitySchemes',
  'security',
]);
const INFO_KEYS: ReadonlySet<string> = new Set([
  'title',
  'version',
  'description',
  'termsOfService',
  'contact',
  'license',
]);
const CONTACT_KEYS: ReadonlySet<string> = new Set(['name', 'url', 'email']);
const LICENSE_KEYS: ReadonlySet<string> = new Set(['name', 'url', 'identifier']);
const SERVER_KEYS: ReadonlySet<string> = new Set(['url', 'description', 'variables']);
const SERVER_VARIABLE_KEYS: ReadonlySet<string> = new Set(['default', 'enum', 'description']);
const SCHEME_KEYS: Record<string, ReadonlySet<string>> = {
  apiKey: new Set(['type', 'description', 'name', 'in']),
  http: new Set(['type', 'description', 'scheme', 'bearerFormat']),
  oauth2: new Set(['type', 'description', 'flows']),
  openIdConnect: new Set(['type', 'description', 'openIdConnectUrl']),
};

function fail(path: string, reason: string): never {
  throw new TypeError(`invalid ${path}: ${reason}`);
}

function assertRecord(value: unknown, path: string): asserts value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    fail(path, 'must be an object');
  }
}

/** Rejects unknown keys; `x-` prefixed extension keys are always allowed and passed through. */
function assertKnownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key) && !key.startsWith('x-')) {
      fail(path, `unknown key "${key}"`);
    }
  }
}

function readExtensions(record: Record<string, unknown>): Record<`x-${string}`, unknown> {
  const extensions: Record<`x-${string}`, unknown> = {};

  for (const key of Object.keys(record).sort()) {
    if (key.startsWith('x-')) {
      extensions[`x-${key.slice(2)}`] = record[key] as unknown;
    }
  }

  return extensions;
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = record[key];

  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    fail(`${path}.${key}`, 'must be a string');
  }

  return value;
}

function readRequiredString(record: Record<string, unknown>, key: string, path: string): string {
  const value = readOptionalString(record, key, path);

  if (value === undefined || value === '') {
    fail(`${path}.${key}`, 'must be a non-empty string');
  }

  return value;
}

function readStringArray(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string[] | undefined {
  const value = record[key];

  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    fail(`${path}.${key}`, 'must be an array of strings');
  }

  return [...value];
}

function readContact(record: Record<string, unknown>, path: string): OpenAPIInfo['contact'] {
  assertKnownKeys(record, CONTACT_KEYS, path);

  const contact: NonNullable<OpenAPIInfo['contact']> = { ...readExtensions(record) };
  const name = readOptionalString(record, 'name', path);
  const url = readOptionalString(record, 'url', path);
  const email = readOptionalString(record, 'email', path);

  if (name !== undefined) contact.name = name;
  if (url !== undefined) contact.url = url;
  if (email !== undefined) contact.email = email;

  return contact;
}

function readLicense(record: Record<string, unknown>, path: string): OpenAPIInfo['license'] {
  assertKnownKeys(record, LICENSE_KEYS, path);

  const license: NonNullable<OpenAPIInfo['license']> = {
    name: readRequiredString(record, 'name', path),
    ...readExtensions(record),
  };
  const url = readOptionalString(record, 'url', path);
  const identifier = readOptionalString(record, 'identifier', path);

  if (url !== undefined) license.url = url;
  if (identifier !== undefined) license.identifier = identifier;

  return license;
}

function readInfo(raw: unknown): OpenAPIInfo {
  assertRecord(raw, 'options.info');
  assertKnownKeys(raw, INFO_KEYS, 'options.info');

  const info: OpenAPIInfo = {
    title: readRequiredString(raw, 'title', 'options.info'),
    version: readRequiredString(raw, 'version', 'options.info'),
    ...readExtensions(raw),
  };
  const description = readOptionalString(raw, 'description', 'options.info');
  const termsOfService = readOptionalString(raw, 'termsOfService', 'options.info');

  if (description !== undefined) info.description = description;
  if (termsOfService !== undefined) info.termsOfService = termsOfService;
  if (raw.contact !== undefined) {
    assertRecord(raw.contact, 'options.info.contact');
    info.contact = readContact(raw.contact, 'options.info.contact');
  }
  if (raw.license !== undefined) {
    assertRecord(raw.license, 'options.info.license');
    info.license = readLicense(raw.license, 'options.info.license');
  }

  return info;
}

function readServerVariable(raw: unknown, path: string): OpenAPIServerVariable {
  assertRecord(raw, path);
  assertKnownKeys(raw, SERVER_VARIABLE_KEYS, path);

  const variable: OpenAPIServerVariable = {
    default: readRequiredString(raw, 'default', path),
    ...readExtensions(raw),
  };
  const enumValues = readStringArray(raw, 'enum', path);
  const description = readOptionalString(raw, 'description', path);

  if (enumValues !== undefined) variable.enum = enumValues;
  if (description !== undefined) variable.description = description;

  return variable;
}

function readServer(raw: unknown, index: number): OpenAPIServer {
  const path = `options.servers[${index}]`;

  assertRecord(raw, path);
  assertKnownKeys(raw, SERVER_KEYS, path);

  const server: OpenAPIServer = {
    url: readRequiredString(raw, 'url', path),
    ...readExtensions(raw),
  };
  const description = readOptionalString(raw, 'description', path);

  if (description !== undefined) server.description = description;
  if (raw.variables !== undefined) {
    assertRecord(raw.variables, `${path}.variables`);
    const variables: Record<string, OpenAPIServerVariable> = {};

    for (const [name, variable] of Object.entries(raw.variables)) {
      variables[name] = readServerVariable(variable, `${path}.variables["${name}"]`);
    }
    server.variables = variables;
  }

  return server;
}

function readServers(raw: unknown): OpenAPIServer[] {
  if (!Array.isArray(raw)) {
    fail('options.servers', 'must be an array');
  }

  return raw.map((server, index) => readServer(server, index));
}

function parseSecurityRequirements(
  raw: unknown,
): { ok: true; value: OpenAPISecurityRequirement[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'must be an array of security requirement objects' };
  }

  const value: OpenAPISecurityRequirement[] = [];

  for (const [index, item] of raw.entries()) {
    if (!isPlainRecord(item)) {
      return { ok: false, reason: `item ${index} must be an object of { schemeName: scopes }` };
    }

    const requirement: OpenAPISecurityRequirement = {};

    for (const [name, scopes] of Object.entries(item)) {
      if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== 'string')) {
        return { ok: false, reason: `scope list for scheme "${name}" must be an array of strings` };
      }
      requirement[name] = [...scopes];
    }
    value.push(requirement);
  }

  return { ok: true, value };
}

function assertKnownSchemeNames(
  requirements: readonly OpenAPISecurityRequirement[],
  schemes: Record<string, OpenAPISecurityScheme>,
  path: string,
): void {
  for (const requirement of requirements) {
    for (const name of Object.keys(requirement)) {
      if (!Object.hasOwn(schemes, name)) {
        fail(path, `security scheme "${name}" is not declared in options.securitySchemes`);
      }
    }
  }
}

function readSecurityScheme(raw: unknown, path: string): OpenAPISecurityScheme {
  assertRecord(raw, path);

  const type = raw.type;

  if (typeof type !== 'string' || !Object.hasOwn(SCHEME_KEYS, type)) {
    fail(`${path}.type`, 'must be one of "apiKey", "http", "oauth2", "openIdConnect"');
  }
  assertKnownKeys(raw, SCHEME_KEYS[type], path);

  const description = readOptionalString(raw, 'description', path);
  const common = {
    type,
    ...(description === undefined ? {} : { description }),
    ...readExtensions(raw),
  };

  if (type === 'apiKey') {
    const location = readRequiredString(raw, 'in', path);

    if (location !== 'query' && location !== 'header' && location !== 'cookie') {
      fail(`${path}.in`, 'must be "query", "header" or "cookie"');
    }

    return { ...common, type, name: readRequiredString(raw, 'name', path), in: location };
  }
  if (type === 'http') {
    const scheme: OpenAPIHttpSecurityScheme = {
      ...common,
      type,
      scheme: readRequiredString(raw, 'scheme', path),
    };
    const bearerFormat = readOptionalString(raw, 'bearerFormat', path);

    if (bearerFormat !== undefined) scheme.bearerFormat = bearerFormat;

    return scheme;
  }
  if (type === 'oauth2') {
    assertRecord(raw.flows, `${path}.flows`);

    return { ...common, type, flows: { ...raw.flows } };
  }

  return {
    ...common,
    type: 'openIdConnect',
    openIdConnectUrl: readRequiredString(raw, 'openIdConnectUrl', path),
  };
}

function readSecuritySchemes(raw: unknown): Record<string, OpenAPISecurityScheme> {
  assertRecord(raw, 'options.securitySchemes');

  const schemes: Record<string, OpenAPISecurityScheme> = {};

  for (const name of Object.keys(raw).sort()) {
    if (name === '') {
      fail('options.securitySchemes', 'scheme names must be non-empty');
    }
    schemes[name] = readSecurityScheme(raw[name], `options.securitySchemes["${name}"]`);
  }

  return schemes;
}

function isRouteLike(value: unknown): value is RouteLike {
  return isPlainRecord(value) && typeof value.method === 'string' && typeof value.path === 'string';
}

function readRoutes(raw: unknown): RouteLike[] {
  if (!Array.isArray(raw)) {
    fail('options.routes', 'must be an array (router.getAllRoutes("array"))');
  }

  return raw.map((route, index) => {
    if (!isRouteLike(route)) {
      fail(`options.routes[${index}]`, 'must expose string "method" and "path" fields');
    }

    return route;
  });
}

function readRegistry(raw: unknown): RegistryLike {
  if (
    !isPlainRecord(raw) ||
    typeof raw.has !== 'function' ||
    typeof raw.toJSONSchema !== 'function'
  ) {
    fail('options.registry', 'must be a SchemaRegistry instance');
  }

  return raw as unknown as RegistryLike;
}

/**
 * validateOptions - Normalizes and type-checks the generator options. Throws `TypeError` (never a
 *                 diagnostic) because every failure here is an application wiring mistake.
 */
function validateOptions(raw: unknown): NormalizedOptions {
  assertRecord(raw, 'options');
  assertKnownKeys(raw, OPTION_KEYS, 'options');

  if (raw.info === undefined) {
    fail('options.info', 'is required');
  }

  const options: NormalizedOptions = {
    routes: readRoutes(raw.routes),
    registry: readRegistry(raw.registry),
    info: readInfo(raw.info),
  };

  if (raw.servers !== undefined) {
    options.servers = readServers(raw.servers);
  }
  if (raw.securitySchemes !== undefined) {
    options.securitySchemes = readSecuritySchemes(raw.securitySchemes);
  }
  if (raw.security !== undefined) {
    const parsed = parseSecurityRequirements(raw.security);

    if (!parsed.ok) {
      fail('options.security', parsed.reason);
    }
    if (options.securitySchemes !== undefined) {
      assertKnownSchemeNames(parsed.value, options.securitySchemes, 'options.security');
    }
    options.security = parsed.value;
  }

  return options;
}

export default validateOptions;

export type { NormalizedOptions, RegistryLike, RouteLike };
export { parseSecurityRequirements };
