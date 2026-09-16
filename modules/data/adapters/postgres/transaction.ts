import { AsyncLocalStorage } from 'node:async_hooks';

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
class PostgresTransactionScope implements Queryable {
  #clients = new AsyncLocalStorage<Client>();
  #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
    return (this.#clients.getStore() ?? this.#pool).query(sql, params);
  }

  async transaction<T>(operation: (client: Client) => Promise<T>): Promise<T> {
    if (this.#clients.getStore() !== undefined)
      throw new DataError('invalid_data', 'nested PostgreSQL transactions are not supported');
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const result = await this.#clients.run(client, () => operation(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        const normalized = postgresError(rollbackError);
        throw new DataError(normalized.code, normalized.message, {
          cause: new AggregateError([error, rollbackError], 'PostgreSQL rollback failed'),
        });
      }
      throw error;
    } finally {
      client.release();
    }
  }
}
function buildPostgresNative(scope: PostgresTransactionScope): SqlNative {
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
    query: (sql, params) => query(scope, sql, params),
    async run(sql, params) {
      await query(scope, sql, params);
    },
    async transaction(fn) {
      return scope.transaction(async (client) => {
        const tx: SqlNative = {
          query: (sql, params) => query(client, sql, params),
          async run(sql, params) {
            await query(client, sql, params);
          },
          transaction: async () => {
            throw new DataError('invalid_data', 'nested transactions are not supported');
          },
        };
        return fn(tx);
      });
    },
  };
}

export type { Pool };
export { buildPostgresNative, PostgresTransactionScope };
