import { DataError } from '../../errors.js';
import { assertNativeParams, assertNativeSql } from '../../internal/nativeArgs.js';
import type { SqlNative } from '../../internal/ports.js';
import { postgresError } from './errors.js';
import type { Queryable } from './read.js';

interface Client extends Queryable {
  release(): void;
}
interface Pool extends Queryable {
  connect(): Promise<Client>;
  end(): Promise<void>;
}
function buildPostgresNative(pool: Pool): SqlNative {
  const query = async (database: Queryable, sql: string, params?: readonly unknown[]) => {
    assertNativeSql(sql);
    assertNativeParams(params);
    try {
      return (await database.query(sql, params)).rows;
    } catch (error) {
      throw postgresError(error);
    }
  };
  return {
    query: (sql, params) => query(pool, sql, params),
    async run(sql, params) {
      await query(pool, sql, params);
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: SqlNative = {
          query: (sql, params) => query(client, sql, params),
          async run(sql, params) {
            await query(client, sql, params);
          },
          transaction: async () => {
            throw new DataError('invalid_data', 'nested transactions are not supported');
          },
        };
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          throw postgresError(rollbackError);
        }
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export type { Pool };
export { buildPostgresNative };
