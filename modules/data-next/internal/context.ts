import { createContext } from '#lib/context';
import { provide } from '#lib/provide';
import type { Step } from '#lib/types';

import type Model from '../Model.js';

interface ContextOptions {
  readonly as?: string;
}

// Reuses `provide()`'s own reserved/duplicate-name validation (see lib/provide.ts's
// `RESERVED_NAMES`) instead of hand-maintaining a second copy of Context's reserved key list here.
// A throwaway `Context` costs nothing at `data.context()` registration time (once per binding, not
// per request) and can never drift from the real rule, unlike a literal copy of the name list.
function assertKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !key) {
    throw new TypeError('context key must be a non-empty string');
  }
  provide(createContext(new Request('http://data-next.internal/')), key, {});
}

function commands(model: Model): object {
  return Object.freeze({
    create: model.create.bind(model),
    findById: model.findById.bind(model),
    findOne: model.findOne.bind(model),
    findMany: model.findMany.bind(model),
    updateById: model.updateById.bind(model),
    deleteById: model.deleteById.bind(model),
  });
}

function createContextStep(
  name: string,
  models: ReadonlyMap<string, Model>,
  options: ContextOptions = {},
): Step {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('context options must be an object');
  }
  if (Object.keys(options).some((key) => key !== 'as')) {
    throw new TypeError('context options only support "as"');
  }
  const key = options.as ?? name;
  assertKey(key);
  // Snapshotting `models` here (at `data.context()` call time) instead of inside the returned Step
  // would miss any `data.model(...)` declared afterward but before the Step actually runs - and
  // `model()`'s own contract promises it is callable "before or after open()" with no ordering
  // requirement against `context()`. Building the frozen view fresh on every request, from
  // whatever the model map holds at that instant, keeps that promise.
  return (context) => {
    const view = Object.freeze(
      Object.fromEntries([...models].map(([modelName, model]) => [modelName, commands(model)])),
    );
    context.provide(key, view).seal();
    return context.steps.next();
  };
}

export type { ContextOptions };
export { createContextStep };
