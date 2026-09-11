// Role mutations (P1-6 split): role CRUD plus the builtin-binding invariant. Reference existence
// ("every grant must name an existing node") is enforced here because it needs a store read.

import { HttpError } from '#lib/errors';

import type { RoleRow } from './models.js';
import type { PermissionStore } from './store.js';
import type { RoleInput } from './types.js';

/** Rejects grants naming nodes that do not exist, so a role can never carry a dangling grant that
 *  silently grants nothing (P1-1 reference-existence validation). */
async function assertGrantsExist(store: PermissionStore, grants: readonly string[]): Promise<void> {
  const unique = [...new Set(grants)];
  const existing = await store.findExistingNodeIds(unique);
  const missing = unique.filter((id) => !existing.has(id));
  if (missing.length > 0) {
    throw new HttpError(400, `grant node does not exist: ${missing.join(', ')}`);
  }
}

/** A builtin role's root grant is what makes `admin`/`everyone` meaningful; removing it would
 *  silently disarm the builtin (D18). */
async function assertBuiltinBinding(
  store: PermissionStore,
  roleName: string,
  grants: readonly string[],
): Promise<void> {
  const rootName =
    roleName === 'admin' ? 'permission' : roleName === 'everyone' ? 'public' : undefined;
  if (!rootName) return;
  const root = await store.findNodeByName(rootName);
  if (!root || !grants.includes(root.id)) {
    throw new HttpError(403, `builtin ${roleName} binding cannot be removed`);
  }
}

export async function createRole(store: PermissionStore, input: RoleInput): Promise<RoleRow> {
  await assertGrantsExist(store, input.grants);
  await store.bumpEpoch();
  const row = await store.roles.create({
    ...(input.description !== undefined && { description: input.description }),
    ...(input.conditions !== undefined && { conditions: [...input.conditions] }),
    name: input.name,
    grants: [...input.grants],
  });
  await store.audit({
    op: 'create',
    targetType: 'role',
    targetId: row.id,
    revision: row.revision,
    via: 'createRole',
  });
  return row;
}

export async function updateRoleGrants(
  store: PermissionStore,
  id: string,
  grants: readonly string[],
): Promise<RoleRow> {
  const role = await store.findRoleById(id);
  if (!role) throw new HttpError(404, `role "${id}" does not exist`);
  await assertGrantsExist(store, grants);
  if (role.builtin) await assertBuiltinBinding(store, role.name, grants);
  await store.bumpEpoch();
  const result = await store.roles.updateById(
    role.id,
    { grants: [...grants] },
    { revision: role.revision },
  );
  if (!result.row) throw new HttpError(409, 'role update did not return a row');
  await store.audit({
    op: 'update',
    targetType: 'role',
    targetId: role.id,
    revision: result.row.revision,
    via: 'updateRoleGrants',
  });
  return result.row;
}

export async function deleteRole(store: PermissionStore, id: string): Promise<number> {
  const role = await store.findRoleById(id);
  if (!role) return 0;
  if (role.builtin) throw new HttpError(403, 'builtin roles cannot be deleted');
  if (await store.hasUsersWithRole(id)) throw new HttpError(403, 'role is still assigned');
  await store.bumpEpoch();
  const affected = await store.roles.deleteById(id);
  if (affected) {
    await store.audit({ op: 'delete', targetType: 'role', targetId: id, via: 'deleteRole' });
  }
  return affected;
}
