import { DataError } from '../../errors.js';

function postgresError(error: unknown): DataError | never {
  if (error instanceof DataError) throw error;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (code === '23505')
      return new DataError('unique_violation', 'PostgreSQL unique constraint violation', {
        cause: error,
      });
    if (code === '40001' || code === '40P01' || code === '55P03')
      return new DataError('busy', 'PostgreSQL transaction is busy', { cause: error });
  }
  return new DataError('invalid_data', 'PostgreSQL operation failed', { cause: error });
}

export { postgresError };
