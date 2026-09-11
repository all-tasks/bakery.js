import type { Database, SQLQueryBindings } from 'bun:sqlite';

import type {
  NormalizedModelDefinition,
  PortableRow,
  ReadPort,
  ResolvedQuery,
  WhereClause,
} from '../../internal/ports.js';
import { decodeRow } from './codec.js';
import { sqliteError } from './errors.js';
import { compileFind, compileWhere, quoteIdentifier } from './sql.js';

function buildReadPort(database: Database, definition: NormalizedModelDefinition): ReadPort {
  return {
    async find(query: ResolvedQuery): Promise<readonly PortableRow[]> {
      try {
        const compiled = compileFind(definition, query);
        const rows = database
          .query<Record<string, unknown>, SQLQueryBindings[]>(
            `SELECT * FROM ${quoteIdentifier(definition.storage)}${compiled.sql}`,
          )
          .all(...compiled.params);
        return rows.map((row) => decodeRow(definition.fields, row));
      } catch (error) {
        throw sqliteError(error);
      }
    },
    async count(where: WhereClause): Promise<number> {
      try {
        const compiled = compileWhere(definition, where);
        const row = database
          .query<{ readonly count: number }, SQLQueryBindings[]>(
            `SELECT COUNT(*) AS count FROM ${quoteIdentifier(definition.storage)}${compiled.sql}`,
          )
          .get(...compiled.params);
        return row?.count ?? 0;
      } catch (error) {
        throw sqliteError(error);
      }
    },
    async exists(where: WhereClause): Promise<boolean> {
      try {
        const compiled = compileWhere(definition, where);
        return (
          database
            .query<{ readonly found: number }, SQLQueryBindings[]>(
              `SELECT 1 AS found FROM ${quoteIdentifier(definition.storage)}${compiled.sql} LIMIT 1`,
            )
            .get(...compiled.params) !== null
        );
      } catch (error) {
        throw sqliteError(error);
      }
    },
  };
}

export { buildReadPort };
