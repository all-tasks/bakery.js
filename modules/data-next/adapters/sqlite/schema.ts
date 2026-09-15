import type { Database } from 'bun:sqlite';

import { DataError } from '../../errors.js';
import type { FieldMeta, NormalizedModelDefinition, SchemaReport } from '../../internal/ports.js';
import { sqliteError } from './errors.js';
import { quoteIdentifier } from './sql.js';
import type { SqliteTransactionOwner } from './transaction.js';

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
  readonly partial: number;
}
interface IndexColumn {
  readonly seqno: number;
  readonly cid: number;
  readonly name: string | null;
  readonly desc: number;
  readonly coll: string;
  readonly key: number;
}
interface IndexValidation {
  readonly problems: readonly string[];
  readonly matched: ReadonlySet<string>;
}
const METADATA_TABLE = '__data_next_schema';

function sqlType(field: FieldMeta): string {
  if (field.isArray || field.base === 'json' || field.base === 'string') return 'TEXT';
  if (field.base === 'boolean') return 'INTEGER';
  return 'REAL';
}
function indexName(
  definition: NormalizedModelDefinition,
  fields: readonly string[],
  unique: boolean,
): string {
  return `data_next_${definition.storage.length}_${definition.storage}_${unique ? 'u' : 'n'}_${fields.map((field) => `${field.length}_${field}`).join('_')}`;
}
function tableSql(definition: NormalizedModelDefinition): string {
  const columns = Object.values(definition.fields).map((field) => {
    if (field.name === 'id') return `${quoteIdentifier(field.name)} TEXT PRIMARY KEY NOT NULL`;
    return `${quoteIdentifier(field.name)} ${sqlType(field)}${field.nullable ? '' : ' NOT NULL'}`;
  });
  return `CREATE TABLE ${quoteIdentifier(definition.storage)} (${columns.join(', ')})`;
}
function catalog(database: Database, table: string): readonly IndexInfo[] {
  return database.query<IndexInfo, []>(`PRAGMA index_list(${quoteIdentifier(table)})`).all();
}
function hasExpectedColumns(
  database: Database,
  index: IndexInfo,
  fields: readonly string[],
): boolean {
  const columns = database
    .query<IndexColumn, []>(`PRAGMA index_xinfo(${quoteIdentifier(index.name)})`)
    .all()
    .filter((column) => column.key === 1)
    .sort((left, right) => left.seqno - right.seqno);
  return (
    index.partial === 0 &&
    columns.length === fields.length &&
    columns.every(
      (column, position) =>
        column.cid >= 0 &&
        column.name === fields[position] &&
        column.desc === 0 &&
        column.coll.toUpperCase() === 'BINARY',
    )
  );
}
function hasSameFields(database: Database, index: IndexInfo, fields: readonly string[]): boolean {
  const columns = database
    .query<{ readonly seqno: number; readonly name: string }, []>(
      `PRAGMA index_info(${quoteIdentifier(index.name)})`,
    )
    .all()
    .sort((left, right) => left.seqno - right.seqno);
  return (
    columns.length === fields.length &&
    columns.every((column, position) => column.name === fields[position])
  );
}
function createIndexes(database: Database, definition: NormalizedModelDefinition): void {
  for (const index of definition.indexes) {
    const unique = index.unique === true;
    database.run(
      `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${quoteIdentifier(indexName(definition, index.fields, unique))} ON ${quoteIdentifier(definition.storage)} (${index.fields.map(quoteIdentifier).join(', ')})`,
    );
  }
}
function createMetadataTable(database: Database): void {
  database.run(
    `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(METADATA_TABLE)} (storage TEXT PRIMARY KEY NOT NULL)`,
  );
}
function hasMetadata(database: Database, definition: NormalizedModelDefinition): boolean {
  return (
    database
      .query<{ readonly storage: string }, [string]>(
        `SELECT storage FROM ${quoteIdentifier(METADATA_TABLE)} WHERE storage = ?`,
      )
      .get(definition.storage) !== null
  );
}
function recordMetadata(database: Database, definition: NormalizedModelDefinition): void {
  database.run(`INSERT INTO ${quoteIdentifier(METADATA_TABLE)} (storage) VALUES (?)`, [
    definition.storage,
  ]);
}
function validateColumns(database: Database, definition: NormalizedModelDefinition): string[] {
  const actual = new Map(
    database
      .query<ColumnInfo, []>(`PRAGMA table_info(${quoteIdentifier(definition.storage)})`)
      .all()
      .map((column) => [column.name, column]),
  );
  const problems: string[] = [];
  for (const field of Object.values(definition.fields)) {
    const column = actual.get(field.name);
    if (!column) {
      problems.push(`missing column "${field.name}"`);
      continue;
    }
    if (column.type.toUpperCase() !== sqlType(field))
      problems.push(`incompatible type for "${field.name}"`);
    if (column.notnull !== Number(!field.nullable))
      problems.push(`incompatible nullability for "${field.name}"`);
    if (field.name === 'id' && (column.pk !== 1 || column.notnull !== 1))
      problems.push('incompatible primary key for "id"');
  }
  return problems;
}
function validateIndexes(
  database: Database,
  definition: NormalizedModelDefinition,
): IndexValidation {
  const available = catalog(database, definition.storage);
  const matched = new Set<string>();
  const problems = definition.indexes.flatMap((expected) => {
    const compatible = available.find(
      (index) =>
        !matched.has(index.name) &&
        index.unique === Number(expected.unique === true) &&
        hasExpectedColumns(database, index, expected.fields),
    );
    if (compatible) {
      matched.add(compatible.name);
      return [];
    }
    return [`missing or incompatible index on "${expected.fields.join(', ')}"`];
  });
  return { problems, matched };
}
function warnings(
  database: Database,
  definition: NormalizedModelDefinition,
  matched: ReadonlySet<string>,
): string[] {
  const declared = new Set(Object.keys(definition.fields));
  const extraColumns = database
    .query<ColumnInfo, []>(`PRAGMA table_info(${quoteIdentifier(definition.storage)})`)
    .all()
    .filter((column) => !declared.has(column.name))
    .map((column) => `extra column "${column.name}"`);
  const extraIndexes = catalog(database, definition.storage)
    .filter((index) => index.origin !== 'pk' && !matched.has(index.name))
    .map((index) => `extra index "${index.name}"`);
  return [...extraColumns, ...extraIndexes];
}
function createSchema(
  database: Database,
  definition: NormalizedModelDefinition,
  transactions: SqliteTransactionOwner,
): void {
  transactions.savepoint('data_next_schema', () => {
    database.run(tableSql(definition));
    createIndexes(database, definition);
    createMetadataTable(database);
    recordMetadata(database, definition);
  });
}
async function ensure(
  database: Database,
  definition: NormalizedModelDefinition,
  transactions: SqliteTransactionOwner,
): Promise<SchemaReport> {
  try {
    const present = database
      .query<{ readonly name: string }, [string, string]>(
        'SELECT name FROM sqlite_master WHERE type = ? AND name = ?',
      )
      .get('table', definition.storage);
    if (!present) {
      createSchema(database, definition, transactions);
      return { ok: true, warnings: [] };
    }
    createMetadataTable(database);
    if (!hasMetadata(database, definition)) {
      const columnProblems = validateColumns(database, definition);
      if (columnProblems.length) {
        throw new DataError('schema_drift', `SQLite schema drift: ${columnProblems.join('; ')}`);
      }
      const indexes = validateIndexes(database, definition);
      if (!indexes.problems.length) {
        recordMetadata(database, definition);
        return { ok: true, warnings: [] };
      }
      if (
        definition.indexes.some((expected) =>
          catalog(database, definition.storage).some(
            (index) =>
              index.origin !== 'pk' &&
              index.unique === Number(expected.unique === true) &&
              hasSameFields(database, index, expected.fields),
          ),
        )
      ) {
        throw new DataError('schema_drift', 'SQLite schema drift: incompatible declared index');
      }
      transactions.savepoint('data_next_schema', () => {
        createIndexes(database, definition);
        recordMetadata(database, definition);
      });
      return { ok: true, warnings: [] };
    }
    const indexes = validateIndexes(database, definition);
    const problems = [...validateColumns(database, definition), ...indexes.problems];
    if (problems.length)
      throw new DataError('schema_drift', `SQLite schema drift: ${problems.join('; ')}`);
    return { ok: true, warnings: warnings(database, definition, indexes.matched) };
  } catch (error) {
    throw sqliteError(error);
  }
}

export { ensure };
