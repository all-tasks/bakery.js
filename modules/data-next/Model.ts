import { DataError } from './errors.js';
import type { DataLifecycle } from './internal/lifecycle.js';
import type {
  BackendSession,
  ModelStore,
  NormalizedModelDefinition,
  PortableRow,
} from './internal/ports.js';
import { normalizeUserValues } from './internal/values.js';

interface ModelDependencies {
  readonly createId: () => string;
  readonly now: () => number;
}

interface UpdateOptions {
  readonly revision?: number;
}

function defaultId(): string {
  if (typeof Bun !== 'undefined' && typeof Bun.randomUUIDv7 === 'function') {
    return Bun.randomUUIDv7();
  }
  return `${Date.now().toString(36).padStart(10, '0')}-${crypto.randomUUID()}`;
}

const DEFAULT_DEPENDENCIES: ModelDependencies = Object.freeze({
  createId: defaultId,
  now: Date.now,
});

function invalid(message: string, cause: unknown): never {
  throw new DataError('invalid_data', message, { cause });
}

function assertId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !id) invalid('id must be a non-empty string', id);
}

function expectedRevision(options: unknown): number | undefined {
  if (options === undefined) return undefined;
  if (!isRecord(options)) {
    invalid('update options must be an object', options);
  }
  if (!Object.hasOwn(options, 'revision')) {
    for (const key of Object.keys(options)) invalid(`unknown update option "${key}"`, options);
    return undefined;
  }
  if (Object.keys(options).length !== 1) invalid('unknown update option', options);
  const revision = options.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    invalid('revision must be a non-negative safe integer', revision);
  }
  return revision;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Model {
  readonly #definition: NormalizedModelDefinition;
  readonly #lifecycle: DataLifecycle;
  readonly #dependencies: ModelDependencies;
  #store: ModelStore | undefined;
  #preparation: Promise<ModelStore> | undefined;

  constructor(
    definition: NormalizedModelDefinition,
    lifecycle: DataLifecycle,
    dependencies: ModelDependencies = DEFAULT_DEPENDENCIES,
  ) {
    this.#definition = definition;
    this.#lifecycle = lifecycle;
    this.#dependencies = dependencies;
  }

  async create(input: unknown): Promise<PortableRow> {
    const values = normalizeUserValues(this.#definition, input, true);
    const now = this.#dependencies.now();
    const row = Object.freeze({
      ...values,
      id: this.#dependencies.createId(),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });
    return this.#withStore((store) => store.insert(row));
  }

  async findById(id: unknown): Promise<PortableRow | null> {
    assertId(id);
    const rows = await this.#withStore((store) => store.find({ where: { id } }));
    return rows[0] ?? null;
  }

  async findOne(query: unknown): Promise<PortableRow | null> {
    const rows = await this.#withStore((store) => store.find(query));
    return rows[0] ?? null;
  }

  async findMany(query: unknown = {}): Promise<readonly PortableRow[]> {
    return this.#withStore((store) => store.find(query));
  }

  async updateById(id: unknown, patch: unknown, options?: UpdateOptions): Promise<PortableRow> {
    assertId(id);
    const changes = normalizeUserValues(this.#definition, patch, false);
    const outcome = await this.#withStore((store) =>
      store.updateById({
        id,
        changes,
        expectedRevision: expectedRevision(options),
        updatedAt: this.#dependencies.now(),
      }),
    );
    if (outcome.kind === 'updated') return outcome.row;
    throw new DataError(outcome.kind, `model "${this.#definition.name}" row was ${outcome.kind}`);
  }

  async deleteById(id: unknown): Promise<boolean> {
    assertId(id);
    return this.#withStore((store) => store.removeById(id));
  }

  async #withStore<T>(operation: (store: ModelStore) => Promise<T>): Promise<T> {
    return this.#lifecycle.withSession(async (session) => operation(await this.#prepare(session)));
  }

  async #prepare(session: BackendSession): Promise<ModelStore> {
    if (this.#store) return this.#store;
    if (this.#preparation) return this.#preparation;
    const store = session.bindModel(this.#definition);
    const preparation = store.prepare().then(() => store);
    this.#preparation = preparation;
    try {
      await preparation;
      this.#store = store;
      return store;
    } catch (error) {
      if (this.#preparation === preparation) this.#preparation = undefined;
      throw error;
    }
  }
}

export type { ModelDependencies, UpdateOptions };
export { DEFAULT_DEPENDENCIES, Model };
export default Model;
