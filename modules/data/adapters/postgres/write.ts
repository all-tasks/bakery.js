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
import { postgresError } from './errors.js';
import type { Queryable } from './read.js';
import { quoteIdentifier } from './sql.js';

function buildWritePort(database: Queryable, definition: NormalizedModelDefinition): WritePort {
  return {
    async insert(row: PortableRow) {
      try {
        const fields = Object.values(definition.fields);
        const values = fields.map((field) => encodeValue(field, row[field.name]));
        const sql = `INSERT INTO ${quoteIdentifier(definition.storage)} (${fields.map((field) => quoteIdentifier(field.name)).join(', ')}) VALUES (${fields.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING *`;
        const result = await database.query(sql, values);
        if (!result.rows[0]) throw new Error('PostgreSQL insert did not return a row');
        return decodeRow(definition.fields, result.rows[0]);
      } catch (error) {
        throw postgresError(error);
      }
    },
    async updateById(command: UpdateCommand): Promise<UpdateOutcome> {
      try {
        const entries = Object.entries(command.changes);
        for (const [name] of entries) {
          if (
            !Object.hasOwn(definition.fields, name) ||
            (SYSTEM_FIELD_NAMES as readonly string[]).includes(name)
          )
            throw new DataError('invalid_data', `invalid update field "${name}"`);
        }
        const values = entries.map(([name, value]) => encodeValue(definition.fields[name], value));
        const assignments = entries.map(
          ([name], index) => `${quoteIdentifier(name)} = $${index + 1}`,
        );
        values.push(command.updatedAt, command.id);
        assignments.push(
          `${quoteIdentifier('revision')} = ${quoteIdentifier('revision')} + 1`,
          `${quoteIdentifier('updatedAt')} = $${values.length - 1}`,
        );
        let where = `${quoteIdentifier('id')} = $${values.length}`;
        if (command.expectedRevision !== undefined) {
          values.push(command.expectedRevision);
          where += ` AND ${quoteIdentifier('revision')} = $${values.length}`;
        }
        const result = await database.query(
          `UPDATE ${quoteIdentifier(definition.storage)} SET ${assignments.join(', ')} WHERE ${where} RETURNING *`,
          values,
        );
        if (result.rows[0])
          return { kind: 'updated', row: decodeRow(definition.fields, result.rows[0]) };
        return command.expectedRevision === undefined
          ? { kind: 'not_found' }
          : { kind: 'conflict' };
      } catch (error) {
        throw postgresError(error);
      }
    },
    async removeById(id: string) {
      try {
        return (
          (
            await database.query(
              `DELETE FROM ${quoteIdentifier(definition.storage)} WHERE ${quoteIdentifier('id')} = $1 RETURNING id`,
              [id],
            )
          ).rows.length > 0
        );
      } catch (error) {
        throw postgresError(error);
      }
    },
  };
}

export { buildWritePort };
