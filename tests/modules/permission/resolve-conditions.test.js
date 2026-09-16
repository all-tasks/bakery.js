// Grant resolution semantics, condition merging, immutability of what a caller receives, and the
// bounded resolved-payload cache (P1-3/P1-5).

import { describe, expect, test } from 'bun:test';

import { toConditionMap } from '#modules/permission';

import { createPermissionFixture, interceptData } from './permission.fixture.js';

describe('module "permission" - resolve and conditions', () => {
  const { createOpenPermission } = createPermissionFixture();

  test('resolves a granted child node and its ancestors', async () => {
    const permission = await createOpenPermission();
    const root = await permission.createNode({ name: 'root', apis: ['GET:/root'] });
    const child = await permission.createNode({
      name: 'child',
      parentId: root.id,
      apis: ['GET:/child'],
    });
    const role = await permission.createRole({ name: 'reader', grants: [child.id] });
    await permission.upsertUser('u_1', { roles: [role.id] });

    const payload = await permission.resolvePermissions('u_1');
    expect(payload.apis).toEqual(['GET:/child', 'GET:/root']);
    expect(Object.isFrozen(payload)).toBe(true);
    expect(Object.isFrozen(payload.apis)).toBe(true);
  });

  test('returns an empty frozen payload for an unknown user', async () => {
    const permission = await createOpenPermission();
    const payload = await permission.resolvePermissions('missing');
    expect(payload.roles).toEqual([]);
    expect(payload.epoch).toBe(0);
    expect(Object.isFrozen(payload.roles)).toBe(true);
  });

  test('does not include descendants when a parent node is granted', async () => {
    const permission = await createOpenPermission();
    const parent = await permission.createNode({ name: 'ancestor', apis: ['GET:/ancestor'] });
    await permission.createNode({
      name: 'descendant',
      parentId: parent.id,
      apis: ['GET:/descendant'],
    });
    const role = await permission.createRole({ name: 'parent-only', grants: [parent.id] });
    await permission.upsertUser('parent-user', { roles: [role.id] });
    expect((await permission.resolvePermissions('parent-user')).apis).toEqual(['GET:/ancestor']);
  });

  test('invalidates a resolved payload when the persisted epoch advances', async () => {
    const permission = await createOpenPermission();
    const before = await permission.resolvePermissions('cache-user');
    await permission.createNode({ name: 'epoch-advance', apis: [] });
    const after = await permission.resolvePermissions('cache-user');
    expect(after.epoch).toBeGreaterThan(before.epoch);
  });

  test('merges user and role conditions by field with deterministic unique values', async () => {
    const permission = await createOpenPermission();
    const node = await permission.createNode({ name: 'condition-node', apis: [] });
    const role = await permission.createRole({
      name: 'condition-role',
      grants: [node.id],
      conditions: [
        { field: 'region', op: 'eq', value: 'us' },
        { field: 'team', op: 'eq', value: 'red' },
      ],
    });
    await permission.upsertUser('condition-user', {
      roles: [role.id],
      conditions: [
        { field: 'region', op: 'in', value: ['eu', 'us'] },
        { field: 'tier', op: 'eq', value: 2 },
      ],
    });
    const payload = await permission.resolvePermissions('condition-user');
    expect(payload.conditions).toEqual([
      { field: 'region', op: 'in', value: ['eu', 'us'] },
      { field: 'team', op: 'eq', value: 'red' },
      { field: 'tier', op: 'eq', value: 2 },
    ]);
    expect(toConditionMap(payload.conditions)).toEqual({
      region: ['eu', 'us'],
      team: ['red'],
      tier: [2],
    });
    expect(Object.isFrozen(payload.conditions)).toBe(true);
  });

  test('keeps an empty frozen condition list for a user without conditions', async () => {
    const permission = await createOpenPermission();
    await permission.upsertUser('no-conditions', { roles: [] });
    const payload = await permission.resolvePermissions('no-conditions');
    expect(payload.conditions).toEqual([]);
    expect(Object.isFrozen(payload.conditions)).toBe(true);
    expect(toConditionMap(payload.conditions)).toEqual({});
  });

  test('freezes values exposed by the condition map', () => {
    const values = toConditionMap([{ field: 'region', op: 'in', value: ['us', 'eu'] }]);
    expect(Object.isFrozen(values)).toBe(true);
    expect(Object.isFrozen(values.region)).toBe(true);
  });

  // P1-5: an object/array condition value must be frozen all the way down - a shallow freeze still
  // let a handler rewrite `conditions[i].value.levels` and change the data-permission semantics it
  // was handed.
  test('deep-freezes nested condition values so a handler cannot rewrite them', async () => {
    const permission = await createOpenPermission();
    const node = await permission.createNode({ name: 'deep-freeze-node', apis: [] });
    const role = await permission.createRole({
      name: 'deep-freeze-role',
      grants: [node.id],
      conditions: [{ field: 'region', op: 'eq', value: { any: ['us'] } }],
    });
    await permission.upsertUser('deep-freeze-user', {
      roles: [role.id],
      conditions: [{ field: 'tier', op: 'eq', value: { levels: [1, 2] } }],
    });
    const payload = await permission.resolvePermissions('deep-freeze-user');
    const tier = payload.conditions.find((condition) => condition.field === 'tier');
    const region = payload.conditions.find((condition) => condition.field === 'region');
    expect(Object.isFrozen(tier.value)).toBe(true);
    expect(Object.isFrozen(tier.value.levels)).toBe(true);
    expect(Object.isFrozen(region.value.any)).toBe(true);
    expect(() => {
      tier.value.levels.push(3);
    }).toThrow(TypeError);
    expect(() => {
      region.value.any.push('eu');
    }).toThrow(TypeError);
    const mapped = toConditionMap(payload.conditions);
    expect(() => {
      mapped.tier.push(9);
    }).toThrow(TypeError);
  });

  // P1-3: the resolved map used to grow without bound with the user cardinality.
  test('bounds the resolved cache and evicts the least recently used user', async () => {
    const clock = 0;
    let userReads = 0;
    const permission = await createOpenPermission(
      { now: () => clock, maxResolvedEntries: 2 },
      (data) =>
        interceptData(data, {
          user: {
            findOne: (original, query) => {
              userReads += 1;
              return original(query);
            },
          },
        }),
    );
    const node = await permission.createNode({ name: 'lru-node', apis: ['GET:/lru'] });
    const role = await permission.createRole({ name: 'lru-role', grants: [node.id] });
    for (const userId of ['u1', 'u2', 'u3']) {
      await permission.upsertUser(userId, { roles: [role.id] });
    }
    userReads = 0; // the upserts above are setup, not what this test measures

    await permission.resolvePermissions('u1');
    await permission.resolvePermissions('u1');
    expect(userReads).toBe(1); // second call served from cache
    await permission.resolvePermissions('u2');
    await permission.resolvePermissions('u3'); // capacity 2: u1 is now the oldest
    expect(userReads).toBe(3);
    await permission.resolvePermissions('u1');
    expect(userReads).toBe(4); // evicted, so read again
    await permission.resolvePermissions('u3');
    expect(userReads).toBe(4); // still resident
  });
});
