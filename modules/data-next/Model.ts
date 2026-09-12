// Type-only surface for `Model`. The runtime class, its constructor token, and `createModel()` -
// the one function that can actually build an instance - live in `internal/model.ts`, imported by
// `Data.ts` alone (see that module for the real implementation and the token-gate comment). This
// file exports no runtime value on purpose: a value export here, next to the class's own
// documented name, would be exactly the "legitimate-looking" deep import that lets any caller
// bypass `Data#model()` and its bookkeeping (declared-name tracking, shared lifecycle) entirely.
// `internal/context.ts` and this module's `Data.ts` both import only the type from here.
export type {
  Model,
  Model as default,
  ModelDependencies,
  UpdateOptions,
} from './internal/model.js';
