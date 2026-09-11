// Composed synchronous input validators for the Permission facade's public methods (P1-1). Each
// returns the normalized value the caller should use, so a facade method is "validate → delegate"
// with no validation branches of its own. Every function here throws TypeError synchronously.

import type { AuditQuery, NodeInput, RoleInput, UserInput } from './types.js';
import {
  assertConditions,
  assertIntegerInRange,
  assertNonEmptyString,
  assertPlainObject,
  assertStringArray,
} from './validate.js';

/** Mirrors the `AUDIT_MAX_LIMIT` / model page ceiling: an audit query may not page wider than one
 *  channel-one scan. */
const AUDIT_MAX_LIMIT = 200;

function assertNoBuiltinField(input: object, label: string): void {
  if ('builtin' in input) {
    throw new TypeError(`${label}.builtin cannot be set through the public API`);
  }
}

export function assertNodeInput(input: unknown): NodeInput {
  assertPlainObject(input, 'node');
  const node = input as NodeInput;
  assertNoBuiltinField(node, 'node');
  assertNonEmptyString(node.name, 'node.name');
  assertStringArray(node.apis, 'node.apis');
  if (node.parentId !== undefined) assertNonEmptyString(node.parentId, 'node.parentId');
  return node;
}

export function assertRoleInput(input: unknown): RoleInput {
  assertPlainObject(input, 'role');
  const role = input as RoleInput;
  assertNoBuiltinField(role, 'role');
  assertNonEmptyString(role.name, 'role.name');
  assertStringArray(role.grants, 'role.grants');
  if (role.description !== undefined) assertNonEmptyString(role.description, 'role.description');
  if (role.conditions !== undefined) assertConditions(role.conditions, 'role.conditions');
  return role;
}

export function assertUserInput(input: unknown): UserInput {
  assertPlainObject(input, 'user');
  const user = input as UserInput;
  assertStringArray(user.roles, 'user.roles');
  if (user.name !== undefined) assertNonEmptyString(user.name, 'user.name');
  if (user.conditions !== undefined) assertConditions(user.conditions, 'user.conditions');
  return user;
}

export function assertAuditQuery(query: unknown): AuditQuery {
  assertPlainObject(query, 'audit query');
  const auditQuery = query as AuditQuery;
  if (auditQuery.limit !== undefined) {
    assertIntegerInRange(auditQuery.limit, 'audit query.limit', 1, AUDIT_MAX_LIMIT);
  }
  if (auditQuery.offset !== undefined) {
    assertIntegerInRange(auditQuery.offset, 'audit query.offset', 0, Number.MAX_SAFE_INTEGER);
  }
  if (auditQuery.op !== undefined) assertNonEmptyString(auditQuery.op, 'audit query.op');
  if (auditQuery.targetType !== undefined) {
    assertNonEmptyString(auditQuery.targetType, 'audit query.targetType');
  }
  if (auditQuery.targetId !== undefined) {
    assertNonEmptyString(auditQuery.targetId, 'audit query.targetId');
  }
  return auditQuery;
}

export { AUDIT_MAX_LIMIT };
