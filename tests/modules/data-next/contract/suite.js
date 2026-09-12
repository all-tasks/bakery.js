import { afterEach, describe } from 'bun:test';

import { runConcurrencyContextContract } from './concurrency-context.js';
import { runCrudValuesContract } from './crud-values.js';
import { runDeclarationSchemaContract } from './declaration-schema.js';
import { runLifecycleContract } from './lifecycle.js';
import { runQueryErrorsContract } from './query-errors.js';

/**
 * Runs only public-API assertions that every backend must satisfy. Factories configure disposable
 * real backends; they do not expose a driver to the contract. Backend-native behavior belongs in
 * that backend's dedicated tests.
 */
function runContractSuite({ name, createData, cleanup, capabilities = {} }) {
  describe(`data-next backend contract: ${name}`, () => {
    afterEach(async () => cleanup());
    runLifecycleContract({ createData, capabilities, name });
    runDeclarationSchemaContract({ createData, name });
    runCrudValuesContract({ createData, name });
    runQueryErrorsContract({ createData, name });
    runConcurrencyContextContract({ createData, name });
  });
}

export { runContractSuite };
