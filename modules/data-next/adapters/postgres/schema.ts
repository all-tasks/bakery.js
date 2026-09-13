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
    if (problems.length)
      throw new DataError('schema_drift', `PostgreSQL schema drift: ${problems.join('; ')}`);
    return { ok: true, warnings: [] };
  } catch (error) {
    throw postgresError(error);
  }
}

export { ensure };
