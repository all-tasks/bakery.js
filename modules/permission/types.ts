import type Data from '#modules/data';
import type { Scope } from '#modules/data';

export interface Condition {
  readonly field: string;
  readonly op: 'eq' | 'in';
  readonly value: unknown;
  readonly ref?: string;
}

export interface SessionPermissionPayload {
  readonly version: 1;
  readonly userId: string;
  readonly issuedAt: number;
  readonly epoch: number;
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  readonly apis: readonly string[];
  readonly conditions: readonly Condition[];
}

export interface SessionSlot {
  readonly permission?: SessionPermissionPayload;
}

export interface NodeInput {
  readonly name: string;
  readonly parentId?: string;
  readonly apis: readonly string[];
}
export interface RoleInput {
  readonly name: string;
  readonly description?: string;
  readonly grants: readonly string[];
  readonly conditions?: readonly Condition[];
}
export interface UserInput {
  readonly name?: string;
  readonly roles: readonly string[];
  readonly conditions?: readonly Condition[];
}

/** Explicit pagination/filter surface of `listAudit()` (P1-5). `limit` is capped at the model's
 *  page size so a management endpoint cannot ask for an unbounded audit dump. Range filtering on
 *  `at` is deliberately absent: channel one's `where` only offers eq/in/has/startsWith, so a time
 *  window cannot be expressed at the database level (recorded as a channel-one capability gap
 *  rather than faked with an in-memory post-filter that would silently break pagination). */
export interface AuditQuery {
  readonly limit?: number;
  readonly offset?: number;
  readonly op?: string;
  readonly targetType?: string;
  readonly targetId?: string;
}

export interface AuditEntry {
  readonly op: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly revision?: number;
  readonly via: string;
}

/** Configuration of the permission facade. Exported publicly (P1-4) so an application can name the
 *  type of the object it passes to `new Permission(...)` without re-declaring it. */
export interface PermissionOptions {
  readonly data: Data;
  readonly scope?: Scope;
  readonly database?: string;
  readonly now?: () => number;
  readonly actor?: { readonly kind: string; readonly id: string };
  /** Milliseconds a resolved payload stays fresh. 1000-5000. Default 1000. */
  readonly cacheTtl?: number;
  /** Ceiling for the per-user resolved-payload LRU. Default 1000. */
  readonly maxResolvedEntries?: number;
  /** Window during which a catalog-miss warning is emitted at most once per endpoint key.
   *  Default 60000. */
  readonly catalogWarnWindowMs?: number;
}

export interface CheckOptions {
  readonly read?: PayloadReader;
  readonly refresh?: PayloadRefresher;
  readonly onRefreshError?: 'deny' | 'staleGrace';
  readonly staleGraceMs?: number;
}

export type PayloadReader = (context: {
  readonly route?: unknown;
  readonly session?: SessionSlot;
}) => SessionPermissionPayload | undefined;
export type PayloadRefresher = (
  context: { readonly route?: unknown; readonly session?: SessionSlot },
  payload: SessionPermissionPayload,
) => void | Promise<void>;

// Permission augments only the Context field it owns (P1-4). The `session` slot belongs to the
// session module - claiming it here would let permission's shape win a merge conflict and silently
// redefine another module's contract, so the default reader reads that optional slot through an
// internal structural view instead (see check.ts).
declare module '#lib/types' {
  interface Context {
    permission?: { readonly payload: SessionPermissionPayload };
  }
}
