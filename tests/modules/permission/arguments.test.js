// P1-1: every public API must reject an argument mistake *synchronously* with a TypeError, so
// `expect(() => permission.createNode(bad)).toThrow(TypeError)` works without `.rejects`. This file
// is the single place that contract is pinned, one case per public entry point.

import { describe, expect, test } from 'bun:test';

import Data from '#modules/data';
import { Permission } from '#modules/permission';

import { createPermissionFixture } from './permission.fixture.js';

describe('module "permission" - argument validation', () => {
  const { createPermission } = createPermissionFixture();

  test('validates constructor options synchronously', () => {
    const data = new Data({ name: 'permission-arguments', dialect: 'sqlite', file: ':memory:' });
    expect(() => new Permission()).toThrow(TypeError);
    expect(() => new Permission({ data: {} })).toThrow(TypeError);
    expect(() => new Permission({ data: null })).toThrow(TypeError);
    expect(() => new Permission({ data, now: 1 })).toThrow(TypeError);
    expect(() => createPermission({ cacheTtl: 999 })).toThrow(TypeError);
    expect(() => createPermission({ cacheTtl: 6000 })).toThrow(TypeError);
    expect(() => createPermission({ maxResolvedEntries: 0 })).toThrow(TypeError);
    expect(() => createPermission({ maxResolvedEntries: 1.5 })).toThrow(TypeError);
    expect(() => createPermission({ catalogWarnWindowMs: -1 })).toThrow(TypeError);
    expect(() => createPermission({ now: 'bogus' })).toThrow(TypeError);
    expect(() => createPermission({ actor: { kind: 'system' } })).toThrow(TypeError);
  });

  test('rejects malformed createNode input before touching the store', () => {
    const permission = createPermission();
    expect(() => permission.createNode()).toThrow(TypeError);
    expect(() => permission.createNode(null)).toThrow(TypeError);
    expect(() => permission.createNode({ name: '', apis: [] })).toThrow(TypeError);
    expect(() => permission.createNode({ name: 'x', apis: 'GET:/x' })).toThrow(TypeError);
    expect(() => permission.createNode({ name: 'x', apis: [''] })).toThrow(TypeError);
    expect(() => permission.createNode({ name: 'x', apis: [1] })).toThrow(TypeError);
    expect(() => permission.createNode({ name: 'x', apis: [], parentId: '' })).toThrow(TypeError);
    expect(() => permission.createNode({ name: 'x', apis: ['GET:/x', 'nope'] })).toThrow(TypeError);
  });

  test('rejects malformed createRole input before touching the store', () => {
    const permission = createPermission();
    expect(() => permission.createRole()).toThrow(TypeError);
    expect(() => permission.createRole({ name: 'r' })).toThrow(TypeError);
    expect(() => permission.createRole({ name: 'r', grants: [3] })).toThrow(TypeError);
    expect(() => permission.createRole({ name: 'r', grants: [], description: '' })).toThrow(
      TypeError,
    );
    expect(() => permission.createRole({ name: 'r', grants: [], conditions: 'x' })).toThrow(
      TypeError,
    );
    expect(() =>
      permission.createRole({ name: 'r', grants: [], conditions: [{ field: 'f', op: 'nope' }] }),
    ).toThrow(TypeError);
    expect(() =>
      permission.createRole({ name: 'r', grants: [], conditions: [{ field: '', op: 'eq' }] }),
    ).toThrow(TypeError);
    expect(() =>
      permission.createRole({ name: 'r', grants: [], conditions: [{ field: 'f' }] }),
    ).toThrow(TypeError);
  });

  test('rejects malformed upsertUser input before touching the store', () => {
    const permission = createPermission();
    expect(() => permission.upsertUser()).toThrow(TypeError);
    expect(() => permission.upsertUser('u')).toThrow(TypeError);
    expect(() => permission.upsertUser('u', {})).toThrow(TypeError);
    expect(() => permission.upsertUser('u', { roles: [null] })).toThrow(TypeError);
    expect(() => permission.upsertUser('u', { roles: [], name: '' })).toThrow(TypeError);
    expect(() => permission.upsertUser('u', { roles: [], conditions: {} })).toThrow(TypeError);
  });

  test('rejects malformed id and list arguments on the remaining mutators', () => {
    const permission = createPermission();
    expect(() => permission.setNodeApis()).toThrow(TypeError);
    expect(() => permission.setNodeApis('id', 'GET:/x')).toThrow(TypeError);
    expect(() => permission.setNodeApis('', [])).toThrow(TypeError);
    expect(() => permission.updateRoleGrants()).toThrow(TypeError);
    expect(() => permission.updateRoleGrants('id', [1])).toThrow(TypeError);
    expect(() => permission.setNodeParent('')).toThrow(TypeError);
    expect(() => permission.setNodeParent('id', '')).toThrow(TypeError);
    expect(() => permission.deleteNode()).toThrow(TypeError);
    expect(() => permission.deleteRole('')).toThrow(TypeError);
    expect(() => permission.deleteUser()).toThrow(TypeError);
    expect(() => permission.resolvePermissions()).toThrow(TypeError);
    expect(() => permission.resolvePermissions('')).toThrow(TypeError);
  });

  test('rejects malformed audit queries synchronously', () => {
    const permission = createPermission();
    expect(() => permission.listAudit(null)).toThrow(TypeError);
    expect(() => permission.listAudit([])).toThrow(TypeError);
    expect(() => permission.listAudit({ limit: 0 })).toThrow(TypeError);
    expect(() => permission.listAudit({ limit: 201 })).toThrow(TypeError);
    expect(() => permission.listAudit({ limit: 1.5 })).toThrow(TypeError);
    expect(() => permission.listAudit({ offset: -1 })).toThrow(TypeError);
    expect(() => permission.listAudit({ op: '' })).toThrow(TypeError);
    expect(() => permission.listAudit({ targetType: 7 })).toThrow(TypeError);
    expect(() => permission.listAudit({ targetId: '' })).toThrow(TypeError);
  });

  // These two used to be asserted as `.rejects.toThrow(TypeError)`. The P1 requirement is that the
  // *synchronous* contract holds, which is strictly stronger than the old promise-rejection
  // assertion: a caller can no longer miss it by forgetting `await`.
  test('rejects a builtin field supplied through public create input synchronously', () => {
    const permission = createPermission();
    expect(() => permission.createNode({ name: 'x', apis: [], builtin: true })).toThrow(TypeError);
    expect(() => permission.createRole({ name: 'y', grants: [], builtin: true })).toThrow(
      TypeError,
    );
  });

  test('rejects dynamic and ALL endpoint keys in the 401 whitelist synchronously', () => {
    const permission = createPermission();
    expect(() => permission.assertWhitelist(['GET:/items/:param'])).toThrow(TypeError);
    expect(() => permission.assertWhitelist(['GET:/items/*'])).toThrow(TypeError);
    expect(() => permission.assertWhitelist(['GET:/users/:id'])).toThrow(TypeError);
    expect(() => permission.assertWhitelist(['ALL:/health'])).toThrow(TypeError);
    expect(() => permission.assertWhitelist('GET:/health')).toThrow(TypeError);
    expect(() => permission.assertWhitelist([7])).toThrow(TypeError);
  });

  test('rejects a wildcard or ALL endpoint on the public node synchronously', () => {
    const permission = createPermission();
    expect(() => permission.createNode({ name: 'public', apis: ['GET:/x/:id'] })).toThrow(
      TypeError,
    );
    expect(() => permission.createNode({ name: 'public', apis: ['ALL:/x'] })).toThrow(TypeError);
  });

  test('rejects an invalid staleGraceMs or onRefreshError check option', () => {
    const permission = createPermission();
    expect(() => permission.check({ staleGraceMs: -1 })).toThrow(TypeError);
    expect(() => permission.check({ onRefreshError: 'bogus' })).toThrow(TypeError);
    expect(() => permission.check({ read: 'nope' })).toThrow(TypeError);
    expect(() => permission.check({ refresh: 'nope' })).toThrow(TypeError);
    expect(() => permission.check(null)).toThrow(TypeError);
  });

  test('rejects a non-router argument to refreshCatalog', () => {
    const permission = createPermission();
    expect(() => permission.refreshCatalog({})).toThrow(TypeError);
    expect(() => permission.refreshCatalog()).toThrow(Error);
  });
});
