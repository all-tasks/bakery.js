// User mutations (P1-6 split): the two write paths that can zero out the admin roster (D31) plus
// role-reference validation.

import { HttpError } from '#lib/errors';

import { withBoundedRetry } from './errors.js';
import type { UserRow } from './models.js';
import type { PermissionStore } from './store.js';
import type { UserInput } from './types.js';

async function assertRolesExist(store: PermissionStore, roles: readonly string[]): Promise<void> {
  const unique = [...new Set(roles)];
  const existing = await store.findExistingRoleIds(unique);
  const missing = unique.filter((id) => !existing.has(id));
  if (missing.length > 0) {
    throw new HttpError(400, `role does not exist: ${missing.join(', ')}`);
  }
}

/** Rejects a role change that would leave zero users holding the admin role (D31/P0-2). Must be
 *  called from inside the adminRoster lock - see PermissionStore#withAdminLock. */
async function assertAdminSurvives(
  store: PermissionStore,
  currentRoles: readonly string[],
  nextRoles: readonly string[],
): Promise<void> {
  const admin = await store.findRoleByName('admin');
  if (!admin) return; // not seeded yet - nothing to protect
  const hadAdmin = currentRoles.includes(admin.id);
  const willHaveAdmin = nextRoles.includes(admin.id);
  if (!hadAdmin || willHaveAdmin) return;
  const adminCount = await store.countUsersWithRole(admin.id);
  if (adminCount <= 1) throw new HttpError(403, 'the last admin user cannot lose the admin role');
}

async function upsertOnce(
  store: PermissionStore,
  userId: string,
  input: UserInput,
): Promise<UserRow> {
  await assertRolesExist(store, input.roles);
  const everyone = await store.findRoleByName('everyone');
  const roles = new Set(input.roles);
  if (everyone) roles.add(everyone.id);
  const nextRoles = [...roles];
  const existing = await store.findUserByUserId(userId);
  if (existing) await assertAdminSurvives(store, existing.roles, nextRoles);
  const patch = {
    ...(input.name !== undefined && { name: input.name }),
    ...(input.conditions !== undefined && { conditions: [...input.conditions] }),
    roles: nextRoles,
  };
  await store.bumpEpoch();
  const row = existing
    ? (await store.users.updateById(existing.id, patch, { revision: existing.revision })).row
    : await store.users.create({ userId, ...patch });
  if (!row) throw new HttpError(409, 'user update did not return a row');
  await store.audit({
    op: existing ? 'update' : 'create',
    targetType: 'user',
    targetId: row.id,
    revision: row.revision,
    via: 'upsertUser',
  });
  return row;
}

/** A concurrent first-write of the same userId collides on `user.userId`'s unique index; the
 *  bounded retry turns that race into a second attempt that observes the now-existing row and
 *  updates it instead of surfacing a raw `unique_violation` to the caller. */
export function upsertUser(
  store: PermissionStore,
  userId: string,
  input: UserInput,
): Promise<UserRow> {
  return store.withAdminLock(() => withBoundedRetry(() => upsertOnce(store, userId, input), 3, 5));
}

export async function deleteUser(store: PermissionStore, userId: string): Promise<number> {
  return store.withAdminLock(async () => {
    const user = await store.findUserByUserId(userId);
    if (!user) return 0;
    await assertAdminSurvives(store, user.roles, []);
    await store.bumpEpoch();
    const affected = await store.users.deleteById(user.id);
    if (affected) {
      await store.audit({
        op: 'delete',
        targetType: 'user',
        targetId: user.id,
        via: 'deleteUser',
      });
    }
    return affected;
  });
}
