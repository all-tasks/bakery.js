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
 *
 * A runner supplies a name and five hooks: `createData`, the two failure-case factories,
 * `runContextStep`, and `cleanup`. The contract creates and holds every session whose identity and
 * behavior it asserts. A runner therefore supplies no concurrency report, counter, scheduler, or
 * outcome. Backend-native setup stays on the runner side of this seam; `contract/**` is portable.
 */
function runContractSuite({
  name,
  createData,
  createOpenFailureCase,
  createSchemaDriftCase,
  runContextStep,
  cleanup,
}) {
  describe(`data-next backend contract: ${name}`, () => {
    const instances = new Set();
    const trackedCreateData = (options) => {
      const data = createData(options);
      instances.add(data);
      return data;
    };
    const trackData = (data) => {
      instances.add(data);
      return data;
    };

    afterEach(async () => {
      await Promise.allSettled([...instances].map((data) => data.close()));
      instances.clear();
      await cleanup();
    });
    runLifecycleContract({ createData: trackedCreateData, createOpenFailureCase, name, trackData });
    runDeclarationSchemaContract({
      createData: trackedCreateData,
      createSchemaDriftCase,
      name,
      trackData,
    });
    runCrudValuesContract({ createData: trackedCreateData, name });
    runQueryErrorsContract({ createData: trackedCreateData, name });
    runConcurrencyContextContract({ createData: trackedCreateData, name, runContextStep });
  });
}

export { runContractSuite };
