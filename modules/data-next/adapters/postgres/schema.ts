import { DataError } from '../../errors.js';
import type { FieldMeta, NormalizedModelDefinition, SchemaReport } from '../../internal/ports.js';
import { postgresError } from './errors.js';
import type { Queryable } from './read.js';
import { quoteIdentifier } from './sql.js';

function sqlType(field: FieldMeta): string {
  // Native PG types preserve booleans/numbers, jsonb preserves JSON structure, and text[] preserves arrays.
  if (field.isArray) return 'text[]';
  if (field.base === 'json') return 'jsonb';
  if (field.base === 'boolean') return 'boolean';
  if (field.base === 'number') return 'double precision';
  return 'text';
}
function indexName(
  definition: NormalizedModelDefinition,
  fields: readonly string[],
  unique: boolean,
): string {
  // PostgreSQL identifiers are capped at 63 bytes; MongoDB's 127-byte index-name cap needs the
  // same approach. Names create indexes only: catalog verification matches index semantics below.
  const source = `${definition.storage}\u0000${unique}\u0000${fields.join('\u0000')}`;
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (const character of source) {
    first = Math.imul(first ^ character.charCodeAt(0), 0x01000193);
    second = Math.imul(second ^ character.charCodeAt(0), 0x85ebca6b);
  }
  return `data_next_${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}
async function indexProblems(
  database: Queryable,
  definition: NormalizedModelDefinition,
): Promise<string[]> {
  const indexes = await database.query(
    `SELECT index_class.relname AS index_name, index_data.indisunique AS is_unique,
      index_data.indpred IS NOT NULL AS is_partial,
      array_to_json(array_agg(attribute.attname ORDER BY key.ordinality)) AS fields
    FROM pg_index AS index_data
    JOIN pg_class AS table_class ON table_class.oid = index_data.indrelid
    JOIN pg_namespace AS namespace ON namespace.oid = table_class.relnamespace
    JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid
    JOIN unnest(index_data.indkey) WITH ORDINALITY AS key(attnum, ordinality) ON true
    JOIN pg_attribute AS attribute ON attribute.attrelid = table_class.oid AND attribute.attnum = key.attnum
    WHERE namespace.nspname = current_schema() AND table_class.relname = $1
    GROUP BY index_class.relname, index_data.indisunique, index_data.indpred`,
    [definition.storage],
  );
  return definition.indexes.flatMap((index) => {
    const name = indexName(definition, index.fields, index.unique === true);
    const sameFields = (item: Record<string, unknown>) => {
      const fields = Array.isArray(item.fields) ? item.fields : [];
      return (
        fields.length === index.fields.length &&
        fields.every((field, fieldIndex) => field === index.fields[fieldIndex])
      );
    };
    const present = indexes.rows.filter(sameFields);
    if (!present.length) return [`missing index "${name}"`];
    if (
      !present.some(
        (item) => item.is_unique === (index.unique === true) && item.is_partial !== true,
      )
    )
      return [`incompatible index "${name}"`];
    return [];
  });
}
// PostgreSQL's own catalog enforces uniqueness on more than just this adapter's declared indexes:
// `CREATE TABLE` itself inserts into `pg_type` (one row per table, for its implicit row type) under
// a unique index on `(typname, typnamespace)`, so two sessions racing the very first `prepare()` for
// an identical declaration - both seeing "table does not exist" under READ COMMITTED - do not race
// `information_schema.tables` at all: the loser's own `CREATE TABLE` fails with a real `23505`
// (verified empirically against this instance) the instant the winner's commits, not a
// PostgreSQL-specific "already exists" code. Treating that failure as "a concurrent caller already
// won" and falling through to the normal catalog-verification path below - the same shape Mongo's
// `establishSchema()` takes for its own duplicate-key race (see adapters/mongo/schema.ts) - is what
// makes the first `prepare()` idempotent instead of a spurious `unique_violation` for two sessions
// that agree on the shape. The winner's own `CREATE INDEX` statements run *after* its `CREATE TABLE`
// commits, though, so the loser can reach that verification before they land; `indexRetries` gives
// the loser a short, bounded window to see them appear rather than misreporting the winner's own
// still-in-flight work as drift. This retry only ever runs on that recovery path - the normal
// "table already existed" branch below still throws on real drift immediately, exactly as before.
const CONCURRENT_CREATE_TABLE_CODE = '23505';
const INDEX_APPEAR_RETRIES = 20;
const INDEX_APPEAR_DELAY_MS = 15;
const METADATA_TABLE = '__data_next_schema';

function isConcurrentCreateConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === CONCURRENT_CREATE_TABLE_CODE
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createTable(
  database: Queryable,
  definition: NormalizedModelDefinition,
): Promise<void> {
  const columns = Object.values(definition.fields).map(
    (field) =>
      `${quoteIdentifier(field.name)} ${sqlType(field)}${field.name === 'id' ? ' PRIMARY KEY NOT NULL' : field.nullable ? '' : ' NOT NULL'}`,
  );
  await database.query(
    `CREATE TABLE ${quoteIdentifier(definition.storage)} (${columns.join(', ')})`,
  );
}
async function createMetadataTable(database: Queryable): Promise<void> {
  try {
    await database.query(
      `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(METADATA_TABLE)} (storage text PRIMARY KEY NOT NULL)`,
    );
  } catch (error) {
    if (!isConcurrentCreateConflict(error)) throw error;
    const present = await database.query(
      'SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1',
      [METADATA_TABLE],
    );
    if (!present.rows.length) throw error;
  }
}
async function hasMetadata(
  database: Queryable,
  definition: NormalizedModelDefinition,
): Promise<boolean> {
  const metadata = await database.query(
    `SELECT storage FROM ${quoteIdentifier(METADATA_TABLE)} WHERE storage = $1`,
    [definition.storage],
  );
  return metadata.rows.length > 0;
}
async function recordMetadata(
  database: Queryable,
  definition: NormalizedModelDefinition,
): Promise<void> {
  try {
    await database.query(`INSERT INTO ${quoteIdentifier(METADATA_TABLE)} (storage) VALUES ($1)`, [
      definition.storage,
    ]);
  } catch (error) {
    if (!isConcurrentCreateConflict(error)) throw error;
  }
}
async function createIndexes(
  database: Queryable,
  definition: NormalizedModelDefinition,
): Promise<void> {
  for (const index of definition.indexes)
    await database.query(
      `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quoteIdentifier(indexName(definition, index.fields, index.unique === true))} ON ${quoteIdentifier(definition.storage)} (${index.fields.map(quoteIdentifier).join(', ')})`,
    );
}
async function columnProblems(
  database: Queryable,
  definition: NormalizedModelDefinition,
): Promise<string[]> {
  const columns = await database.query(
    'SELECT column_name, data_type, udt_name, is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1',
    [definition.storage],
  );
  return Object.values(definition.fields).flatMap((field) => {
    const column = columns.rows.find((item) => item.column_name === field.name);
    const type = field.isArray
      ? column?.udt_name === '_text'
      : column?.data_type === sqlType(field);
    return !column || !type || (column.is_nullable === 'YES') === !field.nullable
      ? [`incompatible column "${field.name}"`]
      : [];
  });
}

async function verifyAgainstCatalog(
  database: Queryable,
  definition: NormalizedModelDefinition,
  indexRetries: number,
): Promise<SchemaReport> {
  const columns = await columnProblems(database, definition);
  let remaining = indexRetries;
  let indexIssues = await indexProblems(database, definition);
  while (indexIssues.length > 0 && remaining > 0) {
    await delay(INDEX_APPEAR_DELAY_MS);
    remaining -= 1;
    indexIssues = await indexProblems(database, definition);
  }
  const problems = [...columns, ...indexIssues];
  if (problems.length)
    throw new DataError('schema_drift', `PostgreSQL schema drift: ${problems.join('; ')}`);
  return { ok: true, warnings: [] };
}

async function ensure(
  database: Queryable,
  definition: NormalizedModelDefinition,
): Promise<SchemaReport> {
  try {
    await createMetadataTable(database);
    const metadataPresent = await hasMetadata(database, definition);
    const present = await database.query(
      'SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1',
      [definition.storage],
    );
    if (!metadataPresent && !present.rows.length) {
      try {
        await createTable(database, definition);
      } catch (error) {
        if (!isConcurrentCreateConflict(error)) throw error;
      }
    }
    if (metadataPresent) return await verifyAgainstCatalog(database, definition, 0);
    const columns = await columnProblems(database, definition);
    if (columns.length)
      throw new DataError('schema_drift', `PostgreSQL schema drift: ${columns.join('; ')}`);
    await createIndexes(database, definition);
    await verifyAgainstCatalog(database, definition, INDEX_APPEAR_RETRIES);
    await recordMetadata(database, definition);
    return { ok: true, warnings: [] };
  } catch (error) {
    throw postgresError(error);
  }
}

export { ensure };
