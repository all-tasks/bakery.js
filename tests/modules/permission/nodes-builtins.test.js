// Node mutations, the persisted tree invariants and builtin reconciliation.

import { describe, expect, test } from 'bun:test';

import { HttpError } from '#lib/errors';

import { createPermissionFixture } from './permission.fixture.js';

describe('module "permission" - nodes and builtins', () => {
  const { createOpenPermission } = createPermissionFixture();

  test('canonicalizes endpoint keys before persisting them', async () => {
    const permission = await createOpenPermission();
    const node = await permission.createNode({ name: 'canon', apis: ['get://users//:id/'] });
    expect(node.apis).toEqual(['GET:/users/:param']);
  });

  test('rejects a parent reference that does not exist', async () => {
    const permission = await createOpenPermission();
    await expect(
      permission.createNode({ name: 'child', parentId: 'unused', apis: [] }),
    ).rejects.toBeInstanceOf(HttpError);
  });

  test('rejects node deletion with children and parent cycles', async () => {
    const permission = await createOpenPermission();
    const parent = await permission.createNode({ name: 'parent', apis: [] });
    const child = await permission.createNode({ name: 'child', parentId: parent.id, apis: [] });
    await expect(permission.deleteNode(parent.id)).rejects.toBeInstanceOf(HttpError);
    await expect(permission.setNodeParent(parent.id, child.id)).rejects.toBeInstanceOf(HttpError);
  });

  test('rejects wildcard, ALL, and dynamic endpoints being assigned to the public node', async () => {
    const permission = await createOpenPermission();
    const pub = await permission.createNode({ name: 'public', apis: [] });
    await expect(permission.setNodeApis(pub.id, ['ALL:/anything'])).rejects.toThrow(TypeError);
    await expect(permission.setNodeApis(pub.id, ['GET:/files/*'])).rejects.toThrow(TypeError);
    await expect(permission.setNodeApis(pub.id, ['GET:/files/:id'])).rejects.toThrow(TypeError);
  });

  test('protects builtin roots and validates the 401 whitelist', async () => {
    const permission = await createOpenPermission();
    await permission.createNode({ name: 'public', apis: ['GET:/health'] });
    await permission.seed();
    await expect(permission.assertWhitelist(['GET:/health'])).resolves.toBeUndefined();
    await expect(permission.assertWhitelist(['GET:/missing'])).rejects.toThrow();
  });

  test('seeds builtins twice without duplication', async () => {
    const permission = await createOpenPermission();
    await expect(permission.seed()).resolves.toBe(permission);
    await expect(permission.seed()).resolves.toBe(permission);
    const roots = await permission.listAudit({ op: 'create', targetType: 'node' });
    expect(roots.length).toBe(2);
  });

  test('seed reconciles a poisoned non-builtin "public" node into the canonical builtin shape', async () => {
    const permission = await createOpenPermission();
    const poisoned = await permission.createNode({ name: 'public', apis: ['GET:/changed'] });
    await permission.seed();
    // setNodeApis on a genuinely builtin node is always rejected; this only rejects here because
    // seed() corrected `builtin` to true on the poisoned row.
    await expect(permission.setNodeApis(poisoned.id, ['GET:/other'])).rejects.toBeInstanceOf(
      HttpError,
    );
    await expect(permission.seed()).resolves.toBe(permission); // idempotent once reconciled
  });

  test('serializes concurrent opposite parent moves so at most one succeeds and the tree stays acyclic', async () => {
    const permission = await createOpenPermission();
    const a = await permission.createNode({ name: 'race-a', apis: ['GET:/race-a'] });
    const b = await permission.createNode({ name: 'race-b', apis: ['GET:/race-b'] });
    const roleA = await permission.createRole({ name: 'race-role-a', grants: [a.id] });
    const roleB = await permission.createRole({ name: 'race-role-b', grants: [b.id] });
    await permission.upsertUser('race-user-a', { roles: [roleA.id] });
    await permission.upsertUser('race-user-b', { roles: [roleB.id] });

    const outcomes = await Promise.allSettled([
      permission.setNodeParent(a.id, b.id),
      permission.setNodeParent(b.id, a.id),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled').length).toBe(1);
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(rejected.length).toBe(1);
    expect(rejected[0].reason).toBeInstanceOf(HttpError);

    const payloadA = await permission.resolvePermissions('race-user-a');
    const payloadB = await permission.resolvePermissions('race-user-b');
    const mutuallyContain =
      payloadA.apis.includes('GET:/race-b') && payloadB.apis.includes('GET:/race-a');
    expect(mutuallyContain).toBe(false);
  });

  test('resolves and protects a parent chain longer than the model page limit', async () => {
    const permission = await createOpenPermission();
    let parent = await permission.createNode({ name: 'deep-0', apis: ['GET:/deep/0'] });
    const root = parent;
    for (let index = 1; index <= 201; index += 1) {
      parent = await permission.createNode({
        name: `deep-${index}`,
        parentId: parent.id,
        apis: [`GET:/deep/${index}`],
      });
    }
    const role = await permission.createRole({ name: 'deep-role', grants: [parent.id] });
    await permission.upsertUser('deep-user', { roles: [role.id] });
    const payload = await permission.resolvePermissions('deep-user');
    expect(payload.apis).toContain('GET:/deep/0');
    expect(payload.apis).toContain('GET:/deep/201');
    await expect(permission.setNodeParent(root.id, parent.id)).rejects.toBeInstanceOf(HttpError);
    await permission.seed();
    const nodeCreates = (await permission.listAudit({ offset: 200 })).filter(
      (entry) => entry.targetType === 'node' && entry.op === 'create',
    );
    const builtinRootId = nodeCreates.at(-2).targetId;
    await expect(permission.setNodeParent(parent.id, builtinRootId)).rejects.toBeInstanceOf(
      HttpError,
    );
  });

  test('deletes a leaf node once and reports an absent node as a no-op', async () => {
    const permission = await createOpenPermission();
    const leaf = await permission.createNode({ name: 'leaf', apis: ['GET:/leaf'] });
    expect(await permission.deleteNode(leaf.id)).toBe(1);
    expect(await permission.deleteNode(leaf.id)).toBe(0);
  });
});
