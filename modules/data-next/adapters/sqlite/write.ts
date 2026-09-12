import type { SQLQueryBindings } from 'bun:sqlite';

import { DataError } from '../../errors.js';
import type {
  NormalizedModelDefinition,
  PortableRow,
  UpdateCommand,
  UpdateOutcome,
  WritePort,
} from '../../internal/ports.js';
import { SYSTEM_FIELD_NAMES } from '../../types.js';
import { decodeRow, encodeValue } from './codec.js';
import { sqliteError } from './errors.js';
import { quoteIdentifier } from './sql.js';
import type { SqliteTransactionOwner } from './transaction.js';

const SYSTEM_FIELD_NAME_SET: ReadonlySet<string> = new Set(SYSTEM_FIELD_NAMES);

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

/** Guards against the write path silently trusting `command.changes`: an unknown key would build a
 *  broken `UPDATE` (`field.isArray` throws deep inside `encodeValue`), and a system-field key
 *  (`id`, `revision`, `createdAt`, `updatedAt`) would let a caller hijack the primary key or forge a
 *  revision instead of `updateById()`'s own bookkeeping owning them. */
function assertUsableChange(definition: NormalizedModelDefinition, name: string): void {
  if (!Object.hasOwn(definition.fields, name)) {
    throw new DataError('invalid_data', `update changes reference an unknown field "${name}"`);
  }
  if (SYSTEM_FIELD_NAME_SET.has(name)) {
    throw new DataError(
      'invalid_data',
      `update changes cannot set the system field "${name}" directly`,
    );
  }
}

function buildUpdate(definition: NormalizedModelDefinition, command: UpdateCommand) {
  const changes = Object.entries(command.changes);
  const fields = definition.fields;
  for (const [name] of changes) assertUsableChange(definition, name);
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
  definition: NormalizedModelDefinition,
  transactions: SqliteTransactionOwner,
): WritePort {
  return {
    async insert(row: PortableRow): Promise<PortableRow> {
      try {
        return await transactions.run((transaction) => {
          exactRevision(row.revision, 'revision');
          const statement = buildInsert(definition, row);
          const inserted = transaction
            .query<Record<string, unknown>>(statement.sql)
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
        return await transactions.run((transaction) => {
          const statement = buildUpdate(definition, command);
          const updated = transaction
            .query<Record<string, unknown>>(statement.sql)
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
        return await transactions.run((transaction) => {
          const removed = transaction
            .query<Record<string, unknown>>(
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
