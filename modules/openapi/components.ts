// Component store for one generation run. Only schemas actually referenced by a visible route's
// HTTP contract are exported: an unrelated, unconvertible registration never blocks a document.
//
// Component names are fixed as `input.<registry-id>` / `output.<registry-id>`. The direction prefix
// keeps the mapping one-to-one (the same id used as a request and as a response produces two
// components) and can never collide with another id's component name.
//
// Each resource is exported at most once per generation, then rebased into its component. The store
// dies with the generation: nothing is cached across calls, because registrations and converter
// closures may change between calls.

import { JSONSchemaExportError, type JSONSchemaIO, type JSONSchemaValue } from '#modules/schema';

import type { RegistryLike } from './config.js';
import { compareText, errorDiagnostic } from './diagnostics.js';
import rebaseResource from './refs.js';
import type { OpenAPIDiagnostic } from './types.js';

interface ComponentReference {
  /** Component key inside `components.schemas`, e.g. `input.user.create`. */
  name: string;
  /** Raw strict export, before `$ref` rebasing - used by parameter projection. */
  raw?: JSONSchemaValue;
  /** Whether the raw export succeeded; a failed reference is reported once per generation. */
  ok: boolean;
}

const TARGET = 'draft-2020-12' as const;

class ComponentStore {
  #registry: RegistryLike;

  #entries = new Map<string, ComponentReference>();

  #schemas = new Map<string, JSONSchemaValue>();

  #diagnostics: OpenAPIDiagnostic[] = [];

  constructor(registry: RegistryLike) {
    this.#registry = registry;
  }

  /** References one `(id, io)` pair, exporting and rebasing it the first time it is seen. */
  reference(id: string, io: JSONSchemaIO, routeKey: string): ComponentReference {
    const cacheKey = `${io}\u0000${id}`;
    const cached = this.#entries.get(cacheKey);

    if (cached !== undefined) {
      return cached;
    }

    const entry: ComponentReference = { name: `${io}.${id}`, ok: false };

    this.#entries.set(cacheKey, entry);

    const raw = this.#exportRaw(id, io, routeKey);

    if (raw === undefined) {
      return entry;
    }

    entry.raw = raw;
    entry.ok = true;

    const rebased = rebaseResource(raw, entry.name, { schemaId: id, io, routeKey });

    this.#diagnostics.push(...rebased.diagnostics);
    this.#schemas.set(entry.name, rebased.resource);

    return entry;
  }

  #exportRaw(id: string, io: JSONSchemaIO, routeKey: string): JSONSchemaValue | undefined {
    if (!this.#registry.has(id)) {
      this.#diagnostics.push(
        errorDiagnostic('SCHEMA_NOT_REGISTERED', `schema "${id}" is not registered`, {
          routeKey,
          schemaId: id,
          io,
        }),
      );
      return undefined;
    }

    try {
      return this.#registry.toJSONSchema(id, { io, target: TARGET });
    } catch (error) {
      if (error instanceof JSONSchemaExportError) {
        this.#diagnostics.push(
          errorDiagnostic('SCHEMA_EXPORT_FAILED', error.message, {
            routeKey,
            schemaId: id,
            io,
            ...(error.pointer === undefined ? {} : { pointer: error.pointer }),
          }),
        );
      } else {
        const message = error instanceof Error ? error.message : String(error);

        this.#diagnostics.push(
          errorDiagnostic('SCHEMA_EXPORT_FAILED', message, { routeKey, schemaId: id, io }),
        );
      }

      return undefined;
    }
  }

  /** Diagnostics raised while exporting/rebasing components, in creation order. */
  get diagnostics(): OpenAPIDiagnostic[] {
    return this.#diagnostics;
  }

  /** `components.schemas`, ASCII-sorted by component name for deterministic output. */
  toSchemas(): Record<string, JSONSchemaValue> {
    return Object.fromEntries(
      [...this.#schemas.entries()].sort(([left], [right]) => compareText(left, right)),
    );
  }
}

export default ComponentStore;

export type { ComponentReference };
