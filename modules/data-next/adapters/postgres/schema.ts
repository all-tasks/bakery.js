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
  return `data_next_${definition.storage.length}_${definition.storage}_${unique ? 'u' : 'n'}_${fields.map((field) => `${field.length}_${field}`).join('_')}`;
}
async function indexProblems(
  database: Queryable,
  definition: NormalizedModelDefinition,
): Promise<string[]> {
  const indexes = await database.query(
    `SELECT index_class.relname AS index_name, index_data.indisunique AS is_unique,
      array_to_json(array_agg(attribute.attname ORDER BY key.ordinality)) AS fields
    FROM pg_index AS index_data
    JOIN pg_class AS table_class ON table_class.oid = index_data.indrelid
    JOIN pg_namespace AS namespace ON namespace.oid = table_class.relnamespace
    JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid
    JOIN unnest(index_data.indkey) WITH ORDINALITY AS key(attnum, ordinality) ON true
    JOIN pg_attribute AS attribute ON attribute.attrelid = table_class.oid AND attribute.attnum = key.attnum
    WHERE namespace.nspname = current_schema() AND table_class.relname = $1
    GROUP BY index_class.relname, index_data.indisunique`,
    [definition.storage],
  );
  return definition.indexes.flatMap((index) => {
    const name = indexName(definition, index.fields, index.unique === true);
    const present = indexes.rows.find((item) => item.index_name === name);
    const fields = Array.isArray(present?.fields) ? present.fields : [];
    if (!present) return [`missing index "${name}"`];
    if (present.is_unique !== (index.unique === true)) return [`incompatible index "${name}"`];
    if (
      fields.length !== index.fields.length ||
      fields.some((field, fieldIndex) => field !== index.fields[fieldIndex])
    )
      return [`incompatible index "${name}"`];
    return [];
  });
}
async function ensure(
  database: Queryable,
  definition: NormalizedModelDefinition,
): Promise<SchemaReport> {
  try {
    const present = await database.query(
      'SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1',
      [definition.storage],
    );
    if (!present.rows.length) {
      const columns = Object.values(definition.fields).map(
        (field) =>
          `${quoteIdentifier(field.name)} ${sqlType(field)}${field.name === 'id' ? ' PRIMARY KEY NOT NULL' : field.nullable ? '' : ' NOT NULL'}`,
      );
      await database.query(
        `CREATE TABLE ${quoteIdentifier(definition.storage)} (${columns.join(', ')})`,
      );
      for (const index of definition.indexes)
        await database.query(
          `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quoteIdentifier(indexName(definition, index.fields, index.unique === true))} ON ${quoteIdentifier(definition.storage)} (${index.fields.map(quoteIdentifier).join(', ')})`,
        );
      return { ok: true, warnings: [] };
    }
    const columns = await database.query(
      'SELECT column_name, data_type, udt_name, is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1',
      [definition.storage],
    );
    const problems = Object.values(definition.fields).flatMap((field) => {
      const column = columns.rows.find((item) => item.column_name === field.name);
      const type = field.isArray
        ? column?.udt_name === '_text'
        : column?.data_type === sqlType(field);
      return !column || !type || (column.is_nullable === 'YES') === !field.nullable
        ? [`incompatible column "${field.name}"`]
        : [];
    });
    problems.push(...(await indexProblems(database, definition)));
    if (problems.length)
      throw new DataError('schema_drift', `PostgreSQL schema drift: ${problems.join('; ')}`);
    return { ok: true, warnings: [] };
  } catch (error) {
    throw postgresError(error);
  }
}

export { ensure };
