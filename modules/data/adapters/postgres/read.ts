import type {
  NormalizedModelDefinition,
  ReadPort,
  ResolvedQuery,
  WhereClause,
} from '../../internal/ports.js';
import { decodeRow } from './codec.js';
import { postgresError } from './errors.js';
import { compileFind, compileWhere, quoteIdentifier } from './sql.js';

interface Queryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
function buildReadPort(database: Queryable, definition: NormalizedModelDefinition): ReadPort {
  return {
    async find(query: ResolvedQuery) {
      try {
        const item = compileFind(definition, query);
        const result = await database.query(
          `SELECT * FROM ${quoteIdentifier(definition.storage)}${item.sql}`,
          item.params,
        );
        return result.rows.map((row) => decodeRow(definition.fields, row));
      } catch (error) {
        throw postgresError(error);
      }
    },
    async count(where: WhereClause) {
      try {
        const item = compileWhere(definition, where);
        const result = await database.query(
          `SELECT COUNT(*)::int AS count FROM ${quoteIdentifier(definition.storage)}${item.sql}`,
          item.params,
        );
        return Number(result.rows[0]?.count ?? 0);
      } catch (error) {
        throw postgresError(error);
      }
    },
    async exists(where: WhereClause) {
      try {
        const item = compileWhere(definition, where);
        const result = await database.query(
          `SELECT 1 FROM ${quoteIdentifier(definition.storage)}${item.sql} LIMIT 1`,
          item.params,
        );
        return result.rows.length > 0;
      } catch (error) {
        throw postgresError(error);
      }
    },
  };
}

export type { Queryable };
export { buildReadPort };
