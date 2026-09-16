// Node mutations (P1-6 split): node CRUD plus the tree/builtin invariants that guard them. Callers
// (the Permission facade) own synchronous argument validation; this module owns everything that can
// only be decided against the store.

import { HttpError } from '#lib/errors';

import type { NodeRow } from './models.js';
import { canonicalizeEndpointKey, isDynamicEndpointKey } from './normalizeEndpointKey.js';
import type { PermissionStore } from './store.js';
import type { NodeInput } from './types.js';

/** Canonicalizes every endpoint key before it is persisted, so a stored key and a catalog key are
 *  always comparable (P0-4). */
export function canonicalizeApis(apis: readonly string[]): string[] {
  return apis.map((api) => canonicalizeEndpointKey(api));
}

/** The public node is the unauthenticated surface: a wildcard or `ALL` key there would expose
 *  every endpoint, so it may only hold exact static paths (D28). Throws synchronously - the check
 *  only needs the node name, which the caller already has. */
export function assertPublicApis(nodeName: string, apis: readonly string[]): void {
  if (nodeName !== 'public') return;
  if (apis.some(isDynamicEndpointKey)) {
    throw new TypeError('the public node cannot hold a wildcard or ALL endpoint key');
  }
}

export async function createNode(
  store: PermissionStore,
  input: NodeInput & { readonly apis: string[] },
): Promise<NodeRow> {
  if (input.parentId) {
    const parent = await store.findNodeById(input.parentId);
    if (!parent) throw new HttpError(400, `parent node "${input.parentId}" does not exist`);
    if (parent.builtin) throw new HttpError(403, 'builtin nodes cannot have children');
  }
  await store.bumpEpoch();
  const row = await store.nodes.create({
    name: input.name,
    // Every declared field is supplied explicitly: a data declaration is all-or-nothing at insert
    // time, so an omitted nullable field is a rejected insert rather than a silent `null`.
    parentId: input.parentId ?? null,
    apis: [...input.apis],
    builtin: null,
  });
  await store.audit({
    op: 'create',
    targetType: 'node',
    targetId: row.id,
    revision: row.revision,
    via: 'createNode',
  });
  return row;
}

export async function setNodeApis(
  store: PermissionStore,
  id: string,
  apis: readonly string[],
): Promise<NodeRow> {
  const canonical = canonicalizeApis(apis);
  const node = await store.findNodeById(id);
  if (!node) throw new HttpError(404, `node "${id}" does not exist`);
  if (node.builtin) throw new HttpError(403, 'builtin node APIs are read-only');
  assertPublicApis(node.name, canonical);
  await store.bumpEpoch();
  const updated = await store.nodes.updateById(
    node.id,
    { apis: canonical },
    { revision: node.revision },
  );
  await store.audit({
    op: 'update',
    targetType: 'node',
    targetId: node.id,
    revision: updated.revision,
    via: 'setNodeApis',
  });
  return updated;
}

/** Walks the prospective parent chain from `parentId` upward, rejecting both a pre-existing cycle
 *  and a move that would make `id` its own ancestor. Runs inside the tree lock - see setNodeParent. */
async function assertAcyclicMove(
  store: PermissionStore,
  id: string,
  parentId: string,
): Promise<void> {
  for (
    let cursor = await store.findNodeById(parentId), seen = new Set<string>();
    cursor;
    cursor = cursor.parentId ? await store.findNodeById(cursor.parentId) : null
  ) {
    if (seen.has(cursor.id)) throw new HttpError(403, 'node parent chain contains a cycle');
    seen.add(cursor.id);
    if (cursor.id === id) throw new HttpError(403, 'node parent would create a cycle');
    if (cursor.builtin) throw new HttpError(403, 'builtin nodes cannot have children');
  }
}

export async function setNodeParent(
  store: PermissionStore,
  id: string,
  parentId?: string,
): Promise<NodeRow> {
  return store.withTreeLock(async () => {
    const node = await store.findNodeById(id);
    if (!node) throw new HttpError(404, `node "${id}" does not exist`);
    if (node.builtin) throw new HttpError(403, 'builtin nodes cannot be moved');
    if (parentId) await assertAcyclicMove(store, id, parentId);
    await store.bumpEpoch();
    const updated = await store.nodes.updateById(
      id,
      { parentId: parentId ?? null },
      { revision: node.revision },
    );
    await store.audit({
      op: 'move',
      targetType: 'node',
      targetId: id,
      revision: updated.revision,
      via: 'setNodeParent',
    });
    return updated;
  });
}

export async function deleteNode(store: PermissionStore, id: string): Promise<number> {
  const node = await store.findNodeById(id);
  if (!node) return 0;
  if (node.builtin) throw new HttpError(403, 'builtin nodes cannot be deleted');
  if (await store.hasChildNodes(id)) {
    throw new HttpError(403, 'nodes with children cannot be deleted');
  }
  await store.bumpEpoch();
  const deleted = await store.nodes.deleteById(id);
  if (deleted) {
    await store.audit({ op: 'delete', targetType: 'node', targetId: id, via: 'deleteNode' });
  }
  return deleted ? 1 : 0;
}
