// Permission - the public facade. It owns three things and nothing else:
//   1. synchronous argument validation, so `expect(() => permission.createNode(bad)).toThrow(TypeError)`
//      works without `.pending`/`.rejects` (P1-1, matching modules/data/Model.ts's contract);
//   2. the catalog / payload / public-API caches and their invalidation (P1-3);
//   3. the step factory returned by `check()`.
// Everything that needs a database round trip lives behind `PermissionStore` and the mutation
// modules, which is what keeps this file auditable (P1-6).

import type { Step } from '#lib/types';
import type { Router } from '#modules/router';

import { seed as seedBuiltins } from './builtins.js';
import { DEFAULT_MAX_RESOLVED_ENTRIES, PermissionReadCaches } from './cache.js';
import { mountCheck } from './check.js';
import { assertAuditQuery, assertNodeInput, assertRoleInput, assertUserInput } from './inputs.js';
import type { AuditRow, NodeRow, RoleRow, UserRow } from './models.js';
import * as nodeOps from './nodes.js';
import {
  canonicalizeEndpointKey,
  isDynamicEndpointKey,
  normalizeEndpointKey,
} from './normalizeEndpointKey.js';
import { assertPermissionOptions } from './options.js';
import { resolvePermissionSnapshot } from './resolve.js';
import * as roleOps from './roles.js';
import { PermissionStore } from './store.js';
import type {
  AuditQuery,
  CheckOptions,
  NodeInput,
  PermissionOptions,
  RoleInput,
  SessionPermissionPayload,
  UserInput,
} from './types.js';
import * as userOps from './users.js';
import { assertNonEmptyString, assertPlainObject, assertStringArray } from './validate.js';

const DEFAULT_CACHE_TTL = 1000;
const DEFAULT_CATALOG_WARN_WINDOW_MS = 60_000;

class Permission {
  readonly #store: PermissionStore;
  readonly #now: () => number;
  readonly #cacheTtl: number;
  readonly #catalogWarnWindowMs: number;
  readonly #caches: PermissionReadCaches;
  #catalog = new Set<string>();
  #catalogRouter: Router | undefined;

  constructor(options: PermissionOptions) {
    assertPermissionOptions(options);
    this.#now = options.now ?? (() => performance.timeOrigin + performance.now());
    this.#cacheTtl = options.cacheTtl ?? DEFAULT_CACHE_TTL;
    this.#catalogWarnWindowMs = options.catalogWarnWindowMs ?? DEFAULT_CATALOG_WARN_WINDOW_MS;
    this.#caches = new PermissionReadCaches(
      options.maxResolvedEntries ?? DEFAULT_MAX_RESOLVED_ENTRIES,
    );
    const scope = options.scope ?? options.data.scope('permission', { database: options.database });
    this.#store = new PermissionStore(scope, {
      now: this.#now,
      actor: options.actor ?? { kind: 'system', id: 'permission' },
      cacheTtl: this.#cacheTtl,
    });
  }

  /** Every authorization write invalidates the local read caches - a resolved payload, the public
   *  API set, and the in-process epoch - so a following read in the same process observes the new
   *  state immediately instead of waiting out a TTL. */
  async #afterWrite<T>(operation: Promise<T>): Promise<T> {
    try {
      return await operation;
    } finally {
      this.#invalidate();
    }
  }

  #invalidate(): void {
    this.#store.invalidateEpoch();
    this.#caches.reset();
  }

  createNode(input: NodeInput): Promise<NodeRow> {
    const node = assertNodeInput(input);
    const apis = nodeOps.canonicalizeApis(node.apis);
    nodeOps.assertPublicApis(node.name, apis);
    return this.#afterWrite(nodeOps.createNode(this.#store, { ...node, apis }));
  }

  createRole(input: RoleInput): Promise<RoleRow> {
    return this.#afterWrite(roleOps.createRole(this.#store, assertRoleInput(input)));
  }

  upsertUser(userId: string, input: UserInput): Promise<UserRow> {
    assertNonEmptyString(userId, 'userId');
    return this.#afterWrite(userOps.upsertUser(this.#store, userId, assertUserInput(input)));
  }

  setNodeApis(id: string, apis: readonly string[]): Promise<NodeRow> {
    assertNonEmptyString(id, 'node id');
    assertStringArray(apis, 'apis');
    return this.#afterWrite(nodeOps.setNodeApis(this.#store, id, apis));
  }

  updateRoleGrants(id: string, grants: readonly string[]): Promise<RoleRow> {
    assertNonEmptyString(id, 'role id');
    assertStringArray(grants, 'grants');
    return this.#afterWrite(roleOps.updateRoleGrants(this.#store, id, grants));
  }

  listAudit(query: AuditQuery = {}): Promise<AuditRow[]> {
    return this.#store.listAudit(assertAuditQuery(query));
  }

  setNodeParent(id: string, parentId?: string): Promise<NodeRow> {
    assertNonEmptyString(id, 'node id');
    if (parentId !== undefined) assertNonEmptyString(parentId, 'parentId');
    return this.#afterWrite(nodeOps.setNodeParent(this.#store, id, parentId));
  }

  deleteNode(id: string): Promise<number> {
    assertNonEmptyString(id, 'node id');
    return this.#afterWrite(nodeOps.deleteNode(this.#store, id));
  }

  deleteRole(id: string): Promise<number> {
    assertNonEmptyString(id, 'role id');
    return this.#afterWrite(roleOps.deleteRole(this.#store, id));
  }

  deleteUser(userId: string): Promise<number> {
    assertNonEmptyString(userId, 'userId');
    return this.#afterWrite(userOps.deleteUser(this.#store, userId));
  }

  refreshCatalog(router?: Router): this {
    if (router !== undefined) {
      if (!router || typeof router.getAllRoutes !== 'function') {
        throw new TypeError('refreshCatalog requires a Router');
      }
      this.#catalogRouter = router;
    }
    if (!this.#catalogRouter) throw new Error('router is required to collect the catalog');
    const routes = this.#catalogRouter.getAllRoutes('array');
    if (!Array.isArray(routes)) throw new Error('router did not return an endpoint array');
    this.#invalidate();
    if (routes.length === 0) {
      this.#catalog = new Set();
      throw new Error('permission endpoint catalog is empty');
    }
    this.#catalog = new Set(routes.map((route) => normalizeEndpointKey(route.method, route.path)));
    return this;
  }

  resolvePermissions(userId: string): Promise<SessionPermissionPayload> {
    assertNonEmptyString(userId, 'userId');
    return this.#resolve(userId);
  }

  async #resolve(userId: string): Promise<SessionPermissionPayload> {
    const epoch = await this.#store.epoch();
    const cached = this.#caches.resolved.get(userId);
    if (cached && cached.epoch === epoch && cached.expires > this.#now()) return cached.payload;
    const user = await this.#store.findUserByUserId(userId);
    if (!user) {
      // A miss for an unknown user is deliberately not cached: caching a negative for an arbitrary
      // attacker-supplied id is exactly the high-cardinality growth the LRU exists to prevent.
      return resolvePermissionSnapshot({
        userId,
        epoch,
        now: this.#now(),
        user: undefined,
        roles: [],
        nodes: [],
      });
    }
    const roles = user.roles.length ? await this.#store.findRolesByIds(user.roles) : [];
    const nodes = await this.#store.allNodes();
    const payload = resolvePermissionSnapshot({
      userId,
      epoch,
      now: this.#now(),
      user,
      roles,
      nodes,
    });
    this.#caches.resolved.set(userId, { epoch, expires: this.#now() + this.#cacheTtl, payload });
    return payload;
  }

  seed(): Promise<this> {
    return this.#afterWrite(
      (async () => {
        await seedBuiltins(this.#store);
        return this;
      })(),
    );
  }

  assertWhitelist(whitelist: readonly string[]): Promise<void> {
    assertStringArray(whitelist, 'whitelist');
    const canonical = whitelist.map((key) => canonicalizeEndpointKey(key));
    for (const key of canonical) {
      if (isDynamicEndpointKey(key)) {
        throw new TypeError('401 whitelist endpoints must be exact static paths');
      }
    }
    return this.#assertWhitelistPublic(canonical);
  }

  async #assertWhitelistPublic(canonical: readonly string[]): Promise<void> {
    const apis = new Set(await this.#loadPublicApis());
    for (const key of canonical) {
      if (!apis.has(key)) throw new Error(`401 whitelist endpoint is not public: ${key}`);
    }
  }

  #loadPublicApis(): Promise<readonly string[]> {
    return this.#caches.publicApis(this.#now(), this.#cacheTtl, async () => {
      const node = await this.#store.findNodeByName('public');
      return node?.apis ?? [];
    });
  }

  check(options: CheckOptions = {}): Step {
    assertPlainObject(options, 'check options');
    return mountCheck(
      {
        store: this.#store,
        caches: this.#caches,
        catalogHas: (key) => this.#catalog.has(key),
        resolve: (userId) => this.resolvePermissions(userId),
        now: this.#now,
        cacheTtl: this.#cacheTtl,
        catalogWarnWindowMs: this.#catalogWarnWindowMs,
      },
      options,
    );
  }
}

export default Permission;
export { Permission };
