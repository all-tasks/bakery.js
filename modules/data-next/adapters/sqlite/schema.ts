import type { Database } from 'bun:sqlite';

import { DataError } from '../../errors.js';
import type { FieldMeta, NormalizedModelDefinition, SchemaReport } from '../../internal/ports.js';
import { sqliteError } from './errors.js';
import { quoteIdentifier } from './sql.js';

interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly pk: number;
}
interface IndexInfo {
  readonly name: string;
  readonly unique: number;
  readonly origin: string;
}
interface IndexColumn {
  readonly name: string;
  readonly seqno: number;
}

function sqlType(field: FieldMeta): string {
  if (field.isArray || field.base === 'json' || field.base === 'string') return 'TEXT';
  if (field.base === 'boolean') return 'INTEGER';
  return 'REAL';
}
function indexName(definition: NormalizedModelDefinition, fields: readonly string[]): string {
  return `data_next_${definition.storage}_${fields.join('_')}`;
}
function tableSql(definition: NormalizedModelDefinition): string {
  const columns = Object.values(definition.fields).map(
    (field) =>
      `${quoteIdentifier(field.name)} ${sqlType(field)}${field.name === 'id' ? ' PRIMARY KEY' : field.nullable ? '' : ' NOT NULL'}`,
  );
  return `CREATE TABLE ${quoteIdentifier(definition.storage)} (${columns.join(', ')})`;
}
function matchingIndex(
  database: Database,
  table: string,
  fields: readonly string[],
  unique: boolean,
): boolean {
  const indexes = database
    .query<IndexInfo, []>(`PRAGMA index_list(${quoteIdentifier(table)})`)
    .all();
  return indexes.some(
    (index) =>
      index.unique === Number(unique) &&
      database
        .query<IndexColumn, []>(`PRAGMA index_info(${quoteIdentifier(index.name)})`)
        .all()
        .sort((left, right) => left.seqno - right.seqno)
        .map((column) => column.name)
        .join('\u0000') === fields.join('\u0000'),
  );
}
function createIndexes(database: Database, definition: NormalizedModelDefinition): void {
  for (const index of definition.indexes) {
    const unique = index.unique ? 'UNIQUE ' : '';
    database.run(
      `CREATE ${unique}INDEX ${quoteIdentifier(indexName(definition, index.fields))} ON ${quoteIdentifier(definition.storage)} (${index.fields.map(quoteIdentifier).join(', ')})`,
    );
  }
}
function validateColumns(database: Database, definition: NormalizedModelDefinition): string[] {
  const columns = database
    .query<ColumnInfo, []>(`PRAGMA table_info(${quoteIdentifier(definition.storage)})`)
    .all();
  const actual = new Map(columns.map((column) => [column.name, column]));
  const problems: string[] = [];
  for (const field of Object.values(definition.fields)) {
    const column = actual.get(field.name);
    if (!column) {
      problems.push(`missing column "${field.name}"`);
      continue;
    }
    if (column.type.toUpperCase() !== sqlType(field))
      problems.push(`incompatible type for "${field.name}"`);
    if (!field.nullable && field.name !== 'id' && column.notnull !== 1)
      problems.push(`incompatible nullability for "${field.name}"`);
  }
  return problems;
}
function validateIndexes(database: Database, definition: NormalizedModelDefinition): string[] {
  return definition.indexes
    .filter(
      (index) => !matchingIndex(database, definition.storage, index.fields, index.unique === true),
    )
    .map((index) => `missing or incompatible index on "${index.fields.join(', ')}"`);
}
function warnings(database: Database, definition: NormalizedModelDefinition): string[] {
  const declared = new Set(Object.keys(definition.fields));
  const extraColumns = database
    .query<ColumnInfo, []>(`PRAGMA table_info(${quoteIdentifier(definition.storage)})`)
    .all()
    .filter((column) => !declared.has(column.name))
    .map((column) => `extra column "${column.name}"`);
  const expected = new Set(definition.indexes.map((index) => indexName(definition, index.fields)));
  const extraIndexes = database
    .query<IndexInfo, []>(`PRAGMA index_list(${quoteIdentifier(definition.storage)})`)
    .all()
    .filter((index) => index.origin !== 'pk' && !expected.has(index.name))
    .map((index) => `extra index "${index.name}"`);
  return [...extraColumns, ...extraIndexes];
}
async function ensure(
  database: Database,
  definition: NormalizedModelDefinition,
): Promise<SchemaReport> {
  try {
    const present = database
      .query<{ readonly name: string }, [string, string]>(
        'SELECT name FROM sqlite_master WHERE type = ? AND name = ?',
      )
      .get('table', definition.storage);
    if (!present) {
      database.run(tableSql(definition));
      createIndexes(database, definition);
      return { ok: true, warnings: [] };
    }
    const problems = [
      ...validateColumns(database, definition),
      ...validateIndexes(database, definition),
    ];
    if (problems.length)
      throw new DataError('schema_drift', `SQLite schema drift: ${problems.join('; ')}`);
    return { ok: true, warnings: warnings(database, definition) };
  } catch (error) {
    throw sqliteError(error);
  }
}

export { ensure };
