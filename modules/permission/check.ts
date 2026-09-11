import { HttpError } from '#lib/errors';
import type { Context, Step } from '#lib/types';

import type { PermissionReadCaches } from './cache.js';
import { normalizeEndpointKey } from './normalizeEndpointKey.js';
import { copyPayload, freezePayload, isPayload } from './payload.js';
import type { PermissionStore } from './store.js';
import type { CheckOptions, SessionPermissionPayload, SessionSlot } from './types.js';
import { isUnauthenticated } from './unauthenticated.js';

interface CheckDeps {
  readonly catalogHas: (key: string) => boolean;
  /** Public-node API list. Cached by the facade, so a warm call performs no database read. */
  readonly publicApis: () => Promise<readonly string[]>;
  readonly epoch: () => Promise<number>;
  readonly resolve: (userId: string) => Promise<SessionPermissionPayload>;
  readonly now: () => number;
  /** Emits the catalog-miss warning subject to the caller's own key-level rate limiting (P2-1).
   *  Throttle state must outlive a single check step - `check()` can be called per mount - so it
   *  is owned by the facade rather than by this factory. */
  readonly warnCatalogMiss: (key: string) => void;
}

/** The `session` slot is owned by the session module, not by permission (P1-4) - permission only
 *  augments `Context.permission`, so the optional slot is read through an internal structural
 *  view rather than by re-declaring another module's Context field. */
function readSessionPermission(context: unknown): SessionPermissionPayload | undefined {
  const slot = (context as { readonly session?: SessionSlot }).session;
  return slot?.permission;
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: frozen legacy debt, see docs.local size budget
export function createCheck(deps: CheckDeps, options: CheckOptions = {}): Step {
  if (options.read !== undefined && typeof options.read !== 'function') {
    throw new TypeError('check option read must be a function');
  }
  if (options.refresh !== undefined && typeof options.refresh !== 'function') {
    throw new TypeError('check option refresh must be a function');
  }
  if (
    options.onRefreshError !== undefined &&
    options.onRefreshError !== 'deny' &&
    options.onRefreshError !== 'staleGrace'
  ) {
    throw new TypeError('onRefreshError must be "deny" or "staleGrace"');
  }
  if (
    options.staleGraceMs !== undefined &&
    (!Number.isInteger(options.staleGraceMs) || options.staleGraceMs < 0)
  ) {
    throw new TypeError('staleGraceMs must be a non-negative integer');
  }
  const read = options.read ?? ((context) => readSessionPermission(context));
  const staleGraceMs = options.staleGraceMs ?? 0;
  const refreshing = new Map<string, Promise<SessionPermissionPayload>>();
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
  return async (context: Context) => {
    const route = context.route;
    if (!route) throw new HttpError(403, 'permission requires a matched route');
    const key = normalizeEndpointKey(route.method, route.path);
    if (!deps.catalogHas(key)) {
      // The warning is rate-limited by the caller; the denial never is.
      deps.warnCatalogMiss(key);
      throw new HttpError(403, 'endpoint is not authorized');
    }
    const publicApis = await deps.publicApis();
    if (publicApis.includes(key)) {
      const existing = read(context);
      const payload = isPayload(existing)
        ? copyPayload(existing, existing.issuedAt)
        : freezePayload(
            {
              userId: '',
              epoch: 0,
              roles: [],
              scopes: [],
              apis: [...publicApis],
              conditions: [],
            },
            deps.now(),
          );
      context.provide('permission', { payload });
      return context.steps.next();
    }
    if (isUnauthenticated(context)) throw new HttpError(403, 'authentication is required');
    let payload = read(context);
    if (!isPayload(payload)) throw new HttpError(403, 'permission payload is unavailable');
    if (payload.epoch < (await deps.epoch())) {
      if (!options.refresh) throw new HttpError(403, 'permission payload is unavailable');
      const active = refreshing.get(payload.userId) ?? deps.resolve(payload.userId);
      refreshing.set(payload.userId, active);
      try {
        const next = await active;
        await options.refresh(context, next);
        payload = next;
      } catch (error) {
        const withinGrace =
          options.onRefreshError === 'staleGrace' &&
          staleGraceMs > 0 &&
          deps.now() - payload.issuedAt <= staleGraceMs;
        if (!withinGrace) {
          const cause = error instanceof Error ? error.message : String(error);
          throw new HttpError(403, `permission refresh failed: ${cause}`, { expose: false });
        }
      } finally {
        refreshing.delete(payload.userId);
      }
    }
    if (!payload.apis.includes(key)) throw new HttpError(403, 'permission denied');
    context.provide('permission', { payload });
    return context.steps.next();
  };
}

/** Everything the facade needs to turn `permission.check(options)` into a step, so the wiring lives
 *  next to the implementation instead of padding the facade. */
export interface CheckMountDeps {
  readonly store: PermissionStore;
  readonly caches: PermissionReadCaches;
  readonly catalogHas: (key: string) => boolean;
  readonly resolve: (userId: string) => Promise<SessionPermissionPayload>;
  readonly now: () => number;
  readonly cacheTtl: number;
  readonly catalogWarnWindowMs: number;
}

export function mountCheck(deps: CheckMountDeps, options: CheckOptions = {}): Step {
  return createCheck(
    {
      catalogHas: deps.catalogHas,
      publicApis: () =>
        deps.caches.publicApis(deps.now(), deps.cacheTtl, async () => {
          const node = await deps.store.findNodeByName('public');
          return node?.apis ?? [];
        }),
      epoch: () => deps.store.epoch(),
      resolve: deps.resolve,
      now: deps.now,
      warnCatalogMiss: (key) => {
        if (!deps.caches.shouldWarnAbout(key, deps.now(), deps.catalogWarnWindowMs)) return;
        console.warn(`permission endpoint is absent from catalog: ${key}`);
      },
    },
    options,
  );
}

export { readSessionPermission };
