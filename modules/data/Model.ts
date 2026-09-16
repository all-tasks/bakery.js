// Type-only public surface for `Model`. The runtime class, its constructor token, and the factory
// that can build an instance are all private to `Data.ts`'s module scope - `Data#model()` is the
// only way to obtain a `Model`, and nothing outside `Data.ts` can name or construct the class.
// This file exists purely so other modules (`internal/context.ts`, this module's tests) can name
// the instance shape; it has no runtime export at all - `import`ing it at runtime yields an empty
// module, so there is no deep path here to bypass `Data#model()`.

import type { PortableRow } from './internal/ports.js';

interface Model {
  create(input: unknown): Promise<PortableRow>;
  findById(id: unknown): Promise<PortableRow | null>;
  findOne(query: unknown): Promise<PortableRow | null>;
  findMany(query?: unknown): Promise<readonly PortableRow[]>;
  count(query?: unknown): Promise<number>;
  exists(query?: unknown): Promise<boolean>;
  updateById(id: unknown, patch: unknown, options?: unknown): Promise<PortableRow>;
  deleteById(id: unknown): Promise<boolean>;
}

export type { Model, Model as default };
