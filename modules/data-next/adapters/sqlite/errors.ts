import { DataError } from '../../errors.js';

function sqliteError(error: unknown): DataError {
  if (error instanceof DataError) return error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')) {
    return new DataError('busy', 'SQLite is busy; retry the operation', { cause: error });
  }
  if (
    code.startsWith('SQLITE_CONSTRAINT_UNIQUE') ||
    code.startsWith('SQLITE_CONSTRAINT_PRIMARYKEY')
  ) {
    return new DataError('unique_violation', 'SQLite unique constraint failed', { cause: error });
  }
  return new DataError('invalid_data', 'SQLite rejected the stored data or query', {
    cause: error,
  });
}

export { sqliteError };
