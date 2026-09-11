import type { StandardSchemaV1 } from '../schema/types.js';
import { compileSchema } from './compileSchema.js';
import type {
  Actor,
  ResourceAuditEvent,
  ResourceBundleV1,
  ResourceCatalogOptions,
  ResourceDefinitionV1,
  ResourceField,
  ResourceSnapshot,
  UpdateResourceOptions,
} from './types.js';
import { validateBundle, validateResource } from './validateDefinition.js';

function fieldSchema(schema: Record<string, unknown>, pointer: string): Record<string, unknown> {
  if (!pointer.startsWith('/')) {
    throw new TypeError('pointer must be a JSON Pointer starting with "/"');
  }

  pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
    .forEach((segment) => {
      const properties = schema.properties;
      const field =
        typeof properties === 'object' && properties !== null && !Array.isArray(properties)
          ? (properties as Record<string, unknown>)[segment]
          : undefined;

      if (typeof field !== 'object' || field === null || Array.isArray(field)) {
        throw new Error(`field "${pointer}" is not defined by the resource schema`);
      }

      schema = field as Record<string, unknown>;
    });

  return schema;
}

class ResourceCatalog {
  #resources = new Map<string, ResourceSnapshot>();

  #audit: ResourceAuditEvent[] = [];

  #uid: () => string;

  constructor(options: ResourceCatalogOptions = {}) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    if (options.uid !== undefined && typeof options.uid !== 'function') {
      throw new TypeError('options.uid must be a function');
    }

    this.#uid = options.uid ?? (() => crypto.randomUUID());
  }

  import(bundle: ResourceBundleV1, _actor: Actor): this {
    validateBundle(bundle);

    const snapshots = bundle.resources.map((resource) => ({
      ...structuredClone(resource),
      uid: this.#uid(),
      revision: 1,
    }));

    snapshots.forEach((snapshot) => {
      this.#resources.set(snapshot.id, snapshot);
      this.#audit.push({
        resourceId: snapshot.id,
        revision: snapshot.revision,
        operation: 'import',
        actor: structuredClone(_actor),
      });
    });

    return this;
  }

  list(): ReadonlyArray<ResourceSnapshot> {
    return [...this.#resources.values()].map((resource) => structuredClone(resource));
  }

  audit(): ReadonlyArray<ResourceAuditEvent> {
    return structuredClone(this.#audit);
  }

  update(definition: ResourceDefinitionV1, options: UpdateResourceOptions): ResourceSnapshot {
    validateResource(definition);
    const current = this.#resources.get(definition.id);

    if (current === undefined) {
      throw new Error(`resource "${definition.id}" is not registered`);
    }
    if (options.expectedRevision !== current.revision) {
      throw new Error(
        `expected revision ${options.expectedRevision} does not match current revision ${current.revision}`,
      );
    }

    const snapshot = {
      ...structuredClone(definition),
      uid: current.uid,
      revision: current.revision + 1,
    };

    this.#resources.set(snapshot.id, snapshot);
    this.#audit.push({
      resourceId: snapshot.id,
      revision: snapshot.revision,
      operation: 'update',
      actor: structuredClone(options.actor),
    });

    return structuredClone(snapshot);
  }

  resolveField(id: string, pointer: string): ResourceField {
    const resource = this.#resources.get(id);

    if (resource === undefined) {
      throw new Error(`resource "${id}" is not registered`);
    }

    return {
      uid: resource.uid,
      resourceId: resource.id,
      revision: resource.revision,
      pointer,
      schema: fieldSchema(resource.schema, pointer),
      annotation: resource.fields?.[pointer],
    };
  }

  resolveSchema(id: string): StandardSchemaV1 {
    const resource = this.#resources.get(id);

    if (resource === undefined) {
      throw new Error(`resource "${id}" is not registered`);
    }

    return compileSchema(resource.schema);
  }

  export(): ResourceBundleV1 {
    return {
      version: 1,
      resources: [...this.#resources.values()]
        .sort((left, right) => left.id.localeCompare(right.id))
        .map(({ uid: _uid, revision: _revision, ...resource }) => structuredClone(resource)),
    };
  }
}

export default ResourceCatalog;
