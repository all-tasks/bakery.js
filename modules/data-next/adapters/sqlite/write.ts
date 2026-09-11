import type { Database, SQLQueryBindings } from 'bun:sqlite';

import type {
  NormalizedModelDefinition,
  PortableRow,
  UpdateCommand,
  UpdateOutcome,
  WritePort,
} from '../../internal/ports.js';
import { decodeRow, encodeValue } from './codec.js';
import { sqliteError } from './errors.js';
import { quoteIdentifier } from './sql.js';
import type { SqliteTransactionOwner } from './transaction.js';

function exactRevision(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function decode(definition: NormalizedModelDefinition, row: Record<string, unknown>): PortableRow {
  const decoded = decodeRow(definition.fields, row);
  exactRevision(decoded.revision, 'stored revision');
  return decoded;
}

function buildInsert(definition: NormalizedModelDefinition, row: PortableRow) {
  const fields = Object.values(definition.fields);
  return {
    sql: `INSERT INTO ${quoteIdentifier(definition.storage)} (${fields.map((field) => quoteIdentifier(field.name)).join(', ')}) VALUES (${fields.map(() => '?').join(', ')}) RETURNING *`,
    params: fields.map((field) => encodeValue(field, row[field.name])),
  };
}

function buildUpdate(definition: NormalizedModelDefinition, command: UpdateCommand) {
  const changes = Object.entries(command.changes);
  const fields = definition.fields;
  const assignments = changes.map(([name]) => `${quoteIdentifier(name)} = ?`);
  const params: SQLQueryBindings[] = changes.map(([name, value]) =>
    encodeValue(fields[name], value),
  );
  assignments.push(`${quoteIdentifier('revision')} = ${quoteIdentifier('revision')} + 1`);
  assignments.push(`${quoteIdentifier('updatedAt')} = ?`);
  params.push(command.updatedAt, command.id);
  let where = `${quoteIdentifier('id')} = ?`;
  if (command.expectedRevision !== undefined) {
    params.push(exactRevision(command.expectedRevision, 'expectedRevision'));
    where += ` AND ${quoteIdentifier('revision')} = ?`;
  }
  return {
    sql: `UPDATE ${quoteIdentifier(definition.storage)} SET ${assignments.join(', ')} WHERE ${where} RETURNING *`,
    params,
  };
}

function buildWritePort(
  database: Database,
  definition: NormalizedModelDefinition,
  transactions: SqliteTransactionOwner,
): WritePort {
  return {
    async insert(row: PortableRow): Promise<PortableRow> {
      try {
        return await transactions.run(() => {
          exactRevision(row.revision, 'revision');
          const statement = buildInsert(definition, row);
          const inserted = database
            .query<Record<string, unknown>, SQLQueryBindings[]>(statement.sql)
            .get(...statement.params);
          if (!inserted) throw new Error('SQLite insert did not return a row');
          return decode(definition, inserted);
        });
      } catch (error) {
        throw sqliteError(error);
      }
    },
    async updateById(command: UpdateCommand): Promise<UpdateOutcome> {
      try {
        return await transactions.run(() => {
          const statement = buildUpdate(definition, command);
          const updated = database
            .query<Record<string, unknown>, SQLQueryBindings[]>(statement.sql)
            .get(...statement.params);
          if (updated) return { kind: 'updated' as const, row: decode(definition, updated) };
          return command.expectedRevision === undefined
            ? { kind: 'not_found' as const }
            : { kind: 'conflict' as const };
        });
      } catch (error) {
        throw sqliteError(error);
      }
    },
    async removeById(id: string): Promise<boolean> {
      try {
        return await transactions.run(() => {
          const removed = database
            .query<Record<string, unknown>, [string]>(
              `DELETE FROM ${quoteIdentifier(definition.storage)} WHERE ${quoteIdentifier('id')} = ? RETURNING ${quoteIdentifier('id')}`,
            )
            .get(id);
          return removed !== null;
        });
      } catch (error) {
        throw sqliteError(error);
      }
    },
  };
}

export { buildWritePort };
