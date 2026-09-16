// Builtin reconciliation (P1-6 split). `seed()` must be idempotent *and* repair a same-named row
// that was planted ahead of it: swallowing the unique-index collision and trusting whatever row
// already existed let a non-builtin "public" node keep governing access as if it were canonical
// (P0-3/D29). Every path here therefore reads back and reconciles the canonical shape.

import { DataError } from '#modules/data';

import type { NodeRow, RoleRow } from './models.js';
import type { PermissionStore } from './store.js';

const MAX_ATTEMPTS = 3;

/** Creates the named root node if absent, or reconciles an existing non-conforming row (wrong
 *  builtin flag / non-root parent) back to the canonical builtin shape. Idempotent: a row already
 *  in canonical shape is left untouched. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
export async function ensureBuiltinNode(store: PermissionStore, name: string): Promise<NodeRow> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const existing = await store.findNodeByName(name);
    if (!existing) {
      try {
        await store.bumpEpoch();
        const row = await store.nodes.create({ name, parentId: null, apis: [], builtin: true });
        await store.audit({
          op: 'create',
          targetType: 'node',
          targetId: row.id,
          revision: row.revision,
          via: 'seed',
        });
        return row;
      } catch (error) {
        if (!(error instanceof DataError) || error.code !== 'unique_violation') throw error;
        continue;
      }
    }
    if (existing.builtin && existing.parentId == null) return existing;
    try {
      await store.bumpEpoch();
      const updated = await store.nodes.updateById(
        existing.id,
        { builtin: true, parentId: null },
        { revision: existing.revision },
      );
      await store.audit({
        op: 'update',
        targetType: 'node',
        targetId: updated.id,
        revision: updated.revision,
        via: 'seed',
      });
      return updated;
    } catch (error) {
      // A lost race (conflict) and a row deleted between the read and this write (not_found) mean
      // the same thing to a reconciler: re-read and reconcile, rather than fail the seed.
      if (!(error instanceof DataError)) throw error;
      if (error.code !== 'conflict' && error.code !== 'not_found') throw error;
    }
  }
  throw new Error(`unable to establish builtin node "${name}"`);
}

/** Same reconciliation contract as ensureBuiltinNode, for the admin/everyone builtin roles:
 *  ensures builtin=true and that the required root grant is present (extra grants a prior
 *  non-builtin row happened to hold are kept, matching D18's "can gain grants" allowance). */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
export async function ensureBuiltinRole(
  store: PermissionStore,
  name: 'admin' | 'everyone',
  rootNodeId: string,
): Promise<RoleRow> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const existing = await store.findRoleByName(name);
    if (!existing) {
      try {
        await store.bumpEpoch();
        const row = await store.roles.create({
          name,
          description: null,
          builtin: true,
          grants: [rootNodeId],
          conditions: null,
        });
        await store.audit({
          op: 'create',
          targetType: 'role',
          targetId: row.id,
          revision: row.revision,
          via: 'seed',
        });
        return row;
      } catch (error) {
        if (!(error instanceof DataError) || error.code !== 'unique_violation') throw error;
        continue;
      }
    }
    const grants = existing.grants.includes(rootNodeId)
      ? existing.grants
      : [...existing.grants, rootNodeId];
    if (existing.builtin && grants.length === existing.grants.length) return existing;
    try {
      await store.bumpEpoch();
      const updated = await store.roles.updateById(
        existing.id,
        { builtin: true, grants },
        { revision: existing.revision },
      );
      await store.audit({
        op: 'update',
        targetType: 'role',
        targetId: updated.id,
        revision: updated.revision,
        via: 'seed',
      });
      return updated;
    } catch (error) {
      // A lost race (conflict) and a row deleted between the read and this write (not_found) mean
      // the same thing to a reconciler: re-read and reconcile, rather than fail the seed.
      if (!(error instanceof DataError)) throw error;
      if (error.code !== 'conflict' && error.code !== 'not_found') throw error;
    }
  }
  throw new Error(`unable to establish builtin role "${name}"`);
}

export async function seed(store: PermissionStore): Promise<void> {
  const permissionRoot = await ensureBuiltinNode(store, 'permission');
  const publicRoot = await ensureBuiltinNode(store, 'public');
  await ensureBuiltinRole(store, 'admin', permissionRoot.id);
  await ensureBuiltinRole(store, 'everyone', publicRoot.id);
}
