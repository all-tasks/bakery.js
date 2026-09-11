// Pure permission resolver (P1-6): given the rows read by the store, compute the immutable payload.
// No I/O, no caches, no clock of its own - `now` is passed in - which is what makes the
// grant-union semantics auditable in one screen.

import { mergeConditions, toConditions } from './conditions.js';
import type { NodeRow, RoleRow, UserRow } from './models.js';
import { freezePayload } from './payload.js';
import type { SessionPermissionPayload } from './types.js';

export interface ResolveInput {
  readonly userId: string;
  readonly epoch: number;
  readonly now: number;
  readonly user: UserRow | undefined;
  readonly roles: readonly RoleRow[];
  readonly nodes: readonly NodeRow[];
}

export function resolvePermissionSnapshot(input: ResolveInput): SessionPermissionPayload {
  const { userId, epoch, now, user, roles, nodes } = input;
  if (!user) {
    return freezePayload({ userId, epoch, roles: [], scopes: [], apis: [], conditions: [] }, now);
  }
  const scopes = [...new Set(roles.flatMap((role) => role.grants))].sort();
  const byId = new Map(nodes.map((node) => [node.id, node]));
  // Grants expand *upward* only: a granted node contributes its own APIs plus its ancestors'.
  // Descendants are intentionally excluded (D13). `effective` doubles as cycle protection for a
  // persisted tree that a crash could still have left cyclic.
  const effective = new Set<string>();
  for (const id of scopes) {
    for (
      let node = byId.get(id);
      node && !effective.has(node.id);
      node = node.parentId ? byId.get(node.parentId) : undefined
    ) {
      effective.add(node.id);
    }
  }
  const apis = [...new Set([...effective].flatMap((id) => byId.get(id)?.apis ?? []))].sort();
  const conditions = mergeConditions([
    ...toConditions(user.conditions, 'user.conditions'),
    ...roles.flatMap((role) => toConditions(role.conditions, `role(${role.id}).conditions`)),
  ]);
  return freezePayload(
    { userId, epoch, roles: roles.map((role) => role.id).sort(), scopes, apis, conditions },
    now,
  );
}
