// Role and user mutations: builtin bindings, the everyone auto-binding, and the last-admin
// invariant including its concurrent paths.

import { describe, expect, test } from 'bun:test';

import { HttpError } from '#lib/errors';
import { createPermissionFixture } from './permission.fixture.js';

describe('module "permission" - roles and users', () => {
  const { createOpenPermission } = createPermissionFixture();

  async function seededAdminRole(permission) {
    await permission.seed();
    const entry = (await permission.listAudit({ op: 'create', targetType: 'role' }))[0];
    return entry.targetId;
  }

  test('binds new users to everyone automatically and preserves it across updates', async () => {
    const permission = await createOpenPermission();
    await permission.seed();
    const role = await permission.createRole({ name: 'extra', grants: [] });
    const created = await permission.upsertUser('member-1', { roles: [role.id] });
    expect(created.roles).toContain(role.id);
    expect(created.roles.length).toBe(2);
    const everyoneId = created.roles.find((id) => id !== role.id);
    const updated = await permission.upsertUser('member-1', { roles: [] });
    expect(updated.roles).toEqual([everyoneId]);
  });

  test('rejects upsertUser clearing roles on the only admin user', async () => {
    const permission = await createOpenPermission();
    const adminId = await seededAdminRole(permission);
    await permission.upsertUser('sole-admin', { roles: [adminId] });
    await expect(permission.upsertUser('sole-admin', { roles: [] })).rejects.toBeInstanceOf(
      HttpError,
    );
  });

  test('rejects a role reference that does not exist', async () => {
    const permission = await createOpenPermission();
    await expect(permission.upsertUser('ghost', { roles: ['nope'] })).rejects.toThrow(
      'role does not exist',
    );
  });

  test('rejects a grant reference that does not exist', async () => {
    const permission = await createOpenPermission();
    await expect(permission.createRole({ name: 'dangling', grants: ['nope'] })).rejects.toThrow(
      'grant node does not exist',
    );
    const node = await permission.createNode({ name: 'real', apis: [] });
    const role = await permission.createRole({ name: 'ok', grants: [node.id] });
    await expect(permission.updateRoleGrants(role.id, ['nope'])).rejects.toThrow(
      'grant node does not exist',
    );
  });

  test('serializes concurrent admin deletions so at least one admin survives', async () => {
    const permission = await createOpenPermission();
    const adminId = await seededAdminRole(permission);
    await permission.upsertUser('admin-race-one', { roles: [adminId] });
    await permission.upsertUser('admin-race-two', { roles: [adminId] });

    const outcomes = await Promise.allSettled([
      permission.deleteUser('admin-race-one'),
      permission.deleteUser('admin-race-two'),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled').length).toBe(1);
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(rejected.length).toBe(1);
    expect(rejected[0].reason).toBeInstanceOf(HttpError);
  });

  test('prevents deleting the final admin but permits deleting one of two admins', async () => {
    const permission = await createOpenPermission();
    const adminId = await seededAdminRole(permission);
    await permission.upsertUser('admin-one', { roles: [adminId] });
    await expect(permission.deleteUser('admin-one')).rejects.toBeInstanceOf(HttpError);
    await permission.upsertUser('admin-two', { roles: [adminId] });
    await expect(permission.deleteUser('admin-one')).resolves.toBe(1);
  });

  test('allows builtin roles to gain a grant but not lose their root grant', async () => {
    const permission = await createOpenPermission();
    await permission.seed();
    const admin = (await permission.listAudit({ op: 'create', targetType: 'role' }))[0];
    const root = (await permission.listAudit({ op: 'create', targetType: 'node' }))[0];
    const extra = await permission.createNode({ name: 'admin-extra', apis: ['GET:/admin-extra'] });
    await expect(
      permission.updateRoleGrants(admin.targetId, [root.targetId, extra.id]),
    ).resolves.toBeDefined();
    await expect(permission.updateRoleGrants(admin.targetId, [extra.id])).rejects.toBeInstanceOf(
      HttpError,
    );
  });

  test('seed corrects a poisoned "admin" role to hold the required root grant and builtin flag', async () => {
    const permission = await createOpenPermission();
    const poisonedAdmin = await permission.createRole({ name: 'admin', grants: [] });
    await permission.seed();
    // Removing the (now-present) root grant is rejected only because seed() marked the role
    // builtin and backfilled the permission-root grant onto it.
    await expect(permission.updateRoleGrants(poisonedAdmin.id, [])).rejects.toBeInstanceOf(
      HttpError,
    );
  });

  test('refuses to delete a role that is still assigned and a builtin role', async () => {
    const permission = await createOpenPermission();
    const adminId = await seededAdminRole(permission);
    const assigned = await permission.createRole({ name: 'assigned', grants: [] });
    await permission.upsertUser('assigned-user', { roles: [assigned.id] });
    await expect(permission.deleteRole(assigned.id)).rejects.toBeInstanceOf(HttpError);
    await expect(permission.deleteRole(adminId)).rejects.toBeInstanceOf(HttpError);
    expect(await permission.deleteRole('absent')).toBe(0);
  });

  test('returns zero when deleting an absent user', async () => {
    const permission = await createOpenPermission();
    await expect(permission.deleteUser('absent')).resolves.toBe(0);
  });

  test('absorbs a concurrent first write of the same user instead of leaking unique_violation', async () => {
    const permission = await createOpenPermission();
    const role = await permission.createRole({ name: 'upsert-role', grants: [] });
    const outcomes = await Promise.allSettled([
      permission.upsertUser('race-upsert', { roles: [role.id] }),
      permission.upsertUser('race-upsert', { roles: [role.id] }),
    ]);
    expect(outcomes.every((outcome) => outcome.status === 'fulfilled')).toBe(true);
    const userAudits = await permission.listAudit({ targetType: 'user' });
    expect(userAudits.map((entry) => entry.op)).toEqual(['create', 'update']);
  });
});
