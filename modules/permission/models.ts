// Model definitions for the permission scope. `Scope` is imported from the data barrel rather than
// from that module's `Scope.ts` file directly (P1-4): reaching into another module's file bypasses
// its published surface, so a dependency-direction assertion test now forbids it repo-wide.

import type { Scope } from '#modules/data';

export function createPermissionModels(scope: Scope) {
  const nodes = scope.model('node', {
    fields: { name: 'string', parentId: 'string?', apis: ['string'], builtin: 'boolean?' },
    indexes: [{ fields: ['name'], unique: true }, { fields: ['parentId'] }],
  });
  const roles = scope.model('role', {
    fields: {
      name: 'string',
      description: 'string?',
      builtin: 'boolean?',
      grants: ['string'],
      conditions: 'json?',
    },
    indexes: [{ fields: ['name'], unique: true }],
  });
  const users = scope.model('user', {
    fields: { userId: 'string', name: 'string?', roles: ['string'], conditions: 'json?' },
    indexes: [{ fields: ['userId'], unique: true }],
  });
  // The audited entity's revision is a real nullable column (P1-5) instead of an `internal:N`
  // string smuggled into `via`; `via` now records the genuine call origin (which public entry
  // point produced the record), so the two facts can be queried independently. The column is
  // named `entityRevision` rather than `revision` because channel one reserves `revision` for the
  // row's own optimistic-lock counter (AUTO_FIELD_NAMES) - see README's capability gaps.
  const audits = scope.model('audit', {
    fields: {
      at: 'number',
      actor: 'json',
      op: 'string',
      targetType: 'string',
      targetId: 'string',
      entityRevision: 'number?',
      via: 'string',
    },
    indexes: [{ fields: ['targetId'] }, { fields: ['at'] }],
  });
  const state = scope.model('state', {
    fields: { name: 'string', value: 'number' },
    indexes: [{ fields: ['name'], unique: true }],
  });
  const locks = scope.model('lock', {
    fields: { name: 'string', expiresAt: 'number' },
    indexes: [{ fields: ['name'], unique: true }],
  });
  return { nodes, roles, users, audits, state, locks };
}

export type PermissionModels = ReturnType<typeof createPermissionModels>;
export type NodeRow = NonNullable<Awaited<ReturnType<PermissionModels['nodes']['findById']>>>;
export type RoleRow = NonNullable<Awaited<ReturnType<PermissionModels['roles']['findById']>>>;
export type UserRow = NonNullable<Awaited<ReturnType<PermissionModels['users']['findById']>>>;
export type AuditRow = NonNullable<Awaited<ReturnType<PermissionModels['audits']['findById']>>>;
