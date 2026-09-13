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
 * `runConcurrentUpdate({ barrier, id, key, participants })` is the one factory that has to supply
 * behavior rather than a handle: it must start `participants` genuinely independent sessions on the
 * store named by `key`, have each one follow `./rendezvous.js`'s protocol (open, `arrive`,
 * `awaitRelease`, then `updateById(id, { active: false }, { revision: 1 })`), and resolve with their
 * settled outcomes as `{ status, value }` / `{ status, reason: { code } }`. It reports nothing about
 * the run itself - the contract measures the overlap on its own barrier and with its own session,
 * because a backend that grades its own concurrency has never once failed that grade. Anything
 * thread- or dialect-specific (workers, connection strings) stays on the runner's side of this
 * seam; `contract/**` is portable.
 */
function runContractSuite({
  name,
  createData,
  createOpenFailureCase,
  createSchemaDriftCase,
  runConcurrentUpdate,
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
    runConcurrencyContextContract({
      createData: trackedCreateData,
      name,
      runConcurrentUpdate,
      runContextStep,
    });
  });
}

export { runContractSuite };
