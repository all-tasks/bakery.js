import { provide } from './provide.js';
import { createRequest } from './request.js';
import { createResponse } from './response.js';

import type { Context } from './types.js';

// Bun.randomUUIDv7() (v1.1.34+) is time-ordered, which suits request ids better than
// crypto.randomUUID() - but it's only present under the real Bun runtime, so fall back for
// any other environment (e.g. tests running under vitest's Node worker pool).
const useUUIDv7 = typeof Bun !== 'undefined' && typeof Bun.randomUUIDv7 === 'function';

function generateRequestId(): string {
  return useUUIDv7 ? Bun.randomUUIDv7() : crypto.randomUUID();
}

function createContext(req: Request): Context {
  const context = {
    req,
    requestId: generateRequestId(),
    externalRequestId: req.headers.get('x-request-id') || undefined,
    request: createRequest(req),
    response: createResponse(),
    throw(error) {
      throw error;
    },
    get next() {
      return this.steps.next;
    },
    provide<T extends object>(name: string, initial: T) {
      return provide(context, name, initial);
    },
  } as Context;

  return context;
}

export default createContext;

export { createContext };
