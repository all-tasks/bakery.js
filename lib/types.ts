import type { ServeOptions } from 'bun';

import type { BodyType, Req } from './request';
import type { Res } from './response';

export type { BodyType, Req, Res };

export interface Cookies {
  [key: string]: string;
}

export type BakeryOptions = Partial<ServeOptions> & {
  /**
   * Last-resort handler for errors that escape the step chain entirely (e.g. thrown before any
   * step runs, or thrown by an error-boundary step itself). Return a Response to replace the
   * default bare 500; return/resolve undefined to keep the default behavior.
   *
   * `context` is the pipeline context whenever it exists: whatever earlier steps already wrote
   * to `context.response` (status, body, headers) stays readable through it. It is `undefined`
   * only when the failure happened before `createContext()` completed, so guard for that case.
   */
  onError?: (
    error: unknown,
    req: Request,
    context: Context | undefined,
  ) => Response | undefined | Promise<Response | undefined>;
};

export interface ProvideHandle<T extends object = Record<string, unknown>> {
  update(patch: Partial<T>): void;
  replace(next: T): void;
  seal(): void;
}

/**
 * Structural view of the matched route exposed on `Context.route`. Both the active router and the
 * frozen legacy router satisfy it; the runtime value is the route's read-only proxy (data fields
 * only; the proxy hides methods).
 */
export interface RouteView {
  readonly method: string;
  readonly path: string;
  readonly steps: readonly Step[];
  readonly meta: Readonly<Record<string, unknown>>;
}

export interface Context {
  req: Request;
  request: Req;
  response: Res;
  route?: RouteView;
  /** bakery-generated request id, always present. */
  requestId: string;
  /** value of the incoming `X-Request-Id` header, if the client sent one. */
  externalRequestId?: string;
  steps: {
    readonly length: number;
    readonly value: Step[];
    readonly index: number;
    readonly current: Step;
    insertStep: (...steps: Step[]) => void;
    insert: (...steps: Step[]) => void;
    after: (...steps: Step[]) => void;
    nextStep: () => Promise<void>;
    next: () => Promise<void>;
  };
  throw: (error: Error) => never;
  next: () => Promise<void>;
  provide<T extends object>(name: string, initial: T): ProvideHandle<T>;
}

export type Step = (context: Context) => Promise<void> | void;

export type ErrorHandler = (error: unknown, context: Context) => void | Promise<void>;
