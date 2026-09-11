// PermissionStore - the only place that touches permission model handles, the persisted authz
// epoch, the audit table and the advisory locks (P1-6). `Permission` stays a public facade; every
// other internal collaborator depends on this narrow store instead of reaching into `Permission`'s
// private fields.

import { HttpError } from '#lib/errors';
import type { Scope } from '#modules/data';
import { DataError } from '#modules/data';

import { withBoundedRetry } from './errors.js';
import type { AuditRow, NodeRow, PermissionModels, RoleRow, UserRow } from './models.js';
import { createPermissionModels } from './models.js';
import type { AuditEntry, AuditQuery } from './types.js';

// Every write that can affect "does at least one admin remain" (upsertUser role changes,
// deleteUser) and every write that can affect the node tree's shape (setNodeParent) is serialized
// through #withLock under one of these names. See #withLock for the residual window this leaves
// open (documented there and in README.md).
const ADMIN_LOCK = 'adminRoster';
const TREE_LOCK = 'tree';
const LOCK_TTL_MS = 5000;
const LOCK_MAX_ATTEMPTS = 200;
const LOCK_RETRY_DELAY_MS = 5;

/** Raw channel-one page size used while walking every node row; also the hard ceiling `listAudit`
 *  exposes, so an audit query can never page wider than one table scan. */
const PAGE_LIMIT = 200;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class PermissionStore {
  readonly models: PermissionModels;
  readonly #now: () => number;
  readonly #actor: { readonly kind: string; readonly id: string };
  readonly #cacheTtl: number;
  #epochCache: { value: number; expires: number } | undefined;

  constructor(
    scope: Scope,
    options: { now: () => number; actor: { kind: string; id: string }; cacheTtl: number },
  ) {
    this.models = createPermissionModels(scope);
    this.#now = options.now;
    this.#actor = options.actor;
    this.#cacheTtl = options.cacheTtl;
  }

  get nodes() {
    return this.models.nodes;
  }
  get roles() {
    return this.models.roles;
  }
  get users() {
    return this.models.users;
  }
  get audits() {
    return this.models.audits;
  }

  /** Drops the in-memory epoch. Called by every authorization write so a subsequent read in this
   *  process observes the advance immediately instead of waiting out the TTL. */
  invalidateEpoch(): void {
    this.#epochCache = undefined;
  }

  async epoch(): Promise<number> {
    if (this.#epochCache && this.#epochCache.expires > this.#now()) return this.#epochCache.value;
    const row = await this.models.state.findOne({ where: { name: 'authzEpoch' } });
    const value = row?.value ?? 0;
    this.#epochCache = { value, expires: this.#now() + this.#cacheTtl };
    return value;
  }

  /** Advances the persisted epoch. Deliberately called *before* the entity write (P0-7): an epoch
   *  write failure must abort the mutation rather than leave other instances unable to observe it.
   *  A bounded retry absorbs the ordinary concurrent-update race; exhaustion rethrows the original
   *  DataError so `conflict` keeps its code instead of collapsing into a code-less Error. */
  async bumpEpoch(): Promise<void> {
    await withBoundedRetry(async () => {
      const row = await this.models.state.findOne({ where: { name: 'authzEpoch' } });
      if (!row) {
        await this.models.state.create({ name: 'authzEpoch', value: 1 });
      } else {
        await this.models.state.updateById(
          row.id,
          { value: row.value + 1 },
          { revision: row.revision },
        );
      }
      this.invalidateEpoch();
    }, 3);
  }

  /** Appends one audit row. The entity revision lands in the real nullable `entityRevision`
   *  column; `via` records the originating entry point (P1-5). */
  async audit(entry: AuditEntry): Promise<void> {
    await this.models.audits.create({
      at: this.#now(),
      actor: this.#actor,
      op: entry.op,
      targetType: entry.targetType,
      targetId: entry.targetId,
      entityRevision: entry.revision ?? null,
      via: entry.via,
    });
  }

  async listAudit(query: AuditQuery): Promise<AuditRow[]> {
    const where: Record<string, unknown> = {};
    if (query.op !== undefined) where.op = query.op;
    if (query.targetType !== undefined) where.targetType = query.targetType;
    if (query.targetId !== undefined) where.targetId = query.targetId;
    return this.models.audits.findMany({
      where,
      orderBy: { at: 'asc', id: 'asc' },
      limit: query.limit ?? 50,
      offset: query.offset ?? 0,
    });
  }

  /**
   * Advisory lock via a unique-named row (create = acquire, deleteById = release), with a TTL so
   * a crash between acquire and release does not wedge the lock forever. This is the only
   * primitive channel one offers for serializing a check-then-write sequence across concurrent
   * callers (no cross-model transactions - see README's "Concurrency and channel one" section for
   * the residual window this still leaves: a crash after acquiring but before the TTL expires
   * blocks that named critical section for up to LOCK_TTL_MS).
   */
  async withAdminLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.#withLock(ADMIN_LOCK, fn);
  }

  async withTreeLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.#withLock(TREE_LOCK, fn);
  }

  async #withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const handle = await this.#acquireLock(name);
    try {
      return await fn();
    } finally {
      await this.models.locks.deleteById(handle.id).catch(() => undefined);
    }
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
  async #acquireLock(name: string): Promise<{ id: string }> {
    for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
      const now = this.#now();
      try {
        const row = await this.models.locks.create({ name, expiresAt: now + LOCK_TTL_MS });
        return { id: row.id };
      } catch (error) {
        if (!(error instanceof DataError) || error.code !== 'unique_violation') throw error;
      }
      const existing = await this.models.locks.findOne({ where: { name } });
      if (existing && existing.expiresAt <= now) {
        try {
          const result = await this.models.locks.updateById(
            existing.id,
            { expiresAt: now + LOCK_TTL_MS },
            { revision: existing.revision },
          );
          if (result.row) return { id: result.row.id };
        } catch (error) {
          if (!(error instanceof DataError) || error.code !== 'conflict') throw error;
        }
      }
      await sleep(LOCK_RETRY_DELAY_MS);
    }
    throw new HttpError(409, `permission lock "${name}" is busy`);
  }

  findNodeByName(name: string): Promise<NodeRow | null> {
    return this.models.nodes.findOne({ where: { name } });
  }

  findNodeById(id: string): Promise<NodeRow | null> {
    return this.models.nodes.findById(id);
  }

  findRoleByName(name: string): Promise<RoleRow | null> {
    return this.models.roles.findOne({ where: { name } });
  }

  findRoleById(id: string): Promise<RoleRow | null> {
    return this.models.roles.findById(id);
  }

  findUserById(id: string): Promise<UserRow | null> {
    return this.models.users.findById(id);
  }

  findUserByUserId(userId: string): Promise<UserRow | null> {
    return this.models.users.findOne({ where: { userId } });
  }

  async findExistingNodeIds(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.models.nodes.findMany({ where: { id: { in: [...ids] } } });
    return new Set(rows.map((row) => row.id));
  }

  async findExistingRoleIds(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.models.roles.findMany({ where: { id: { in: [...ids] } } });
    return new Set(rows.map((row) => row.id));
  }

  findRolesByIds(ids: readonly string[]): Promise<RoleRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.models.roles.findMany({ where: { id: { in: [...ids] } } });
  }

  countUsersWithRole(roleId: string): Promise<number> {
    return this.models.users.count({ where: { roles: { has: roleId } } });
  }

  hasChildNodes(id: string): Promise<boolean> {
    return this.models.nodes.exists({ where: { parentId: id } });
  }

  hasUsersWithRole(roleId: string): Promise<boolean> {
    return this.models.users.exists({ where: { roles: { has: roleId } } });
  }

  /** Reads every node row through channel one's paging API. A single `findMany` is capped at
   *  PAGE_LIMIT, so a tree deeper/wider than that silently lost ancestors before. */
  async allNodes(): Promise<NodeRow[]> {
    const rows: NodeRow[] = [];
    for (let offset = 0; ; offset += PAGE_LIMIT) {
      const page = await this.models.nodes.findMany({ limit: PAGE_LIMIT, offset });
      rows.push(...page);
      if (page.length < PAGE_LIMIT) return rows;
    }
  }
}

export default PermissionStore;
export { ADMIN_LOCK, PAGE_LIMIT, PermissionStore, TREE_LOCK };
