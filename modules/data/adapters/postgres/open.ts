import { DataError } from '../../errors.js';
import type {
  BackendSession,
  ModelStore,
  NormalizedModelDefinition,
} from '../../internal/ports.js';
import type { PostgresConfig } from '../../types.js';
import { buildReadPort, type Queryable } from './read.js';
import { ensure } from './schema.js';
import { buildPostgresNative, type Pool, PostgresTransactionScope } from './transaction.js';
import { buildWritePort } from './write.js';

function buildStore(pool: Queryable, definition: NormalizedModelDefinition): ModelStore {
  const read = buildReadPort(pool, definition);
  const write = buildWritePort(pool, definition);
  return Object.freeze({
    prepare: () => ensure(pool, definition),
    find: read.find,
    count: read.count,
    exists: read.exists,
    insert: write.insert,
    updateById: write.updateById,
    removeById: write.removeById,
  });
}
function schemaOption(config: PostgresConfig): string | undefined {
  const schema =
    typeof config.options === 'object' &&
    config.options !== null &&
    'schema' in config.options &&
    typeof config.options.schema === 'string'
      ? config.options.schema
      : undefined;
  if (schema !== undefined && !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(schema)) {
    throw new DataError('invalid_data', 'PostgreSQL schema option must be a bare identifier');
  }
  return schema;
}
async function openPostgresSession(
  config: PostgresConfig,
): Promise<Extract<BackendSession, { readonly kind: 'postgres' }>> {
  const schema = schemaOption(config);
  let module: { Pool: new (config: { connectionString: string; options?: string }) => Pool };
  try {
    module = await import('pg');
  } catch (error) {
    throw new DataError(
      'unsupported',
      'PostgreSQL support requires the optional "pg" package. Install it with: bun add pg',
      { cause: error },
    );
  }
  const options = schema === undefined ? undefined : `-c search_path=${schema}`;
  const pool = new module.Pool({ connectionString: config.url, options });
  try {
    await pool.query('SELECT 1');
  } catch (error) {
    await pool.end();
    throw error;
  }
  const scope = new PostgresTransactionScope(pool);
  return Object.freeze({
    kind: 'postgres' as const,
    raw: pool,
    native: buildPostgresNative(scope),
    bindModel: (definition: NormalizedModelDefinition) => buildStore(scope, definition),
    close: () => pool.end(),
  });
}

export { openPostgresSession };
