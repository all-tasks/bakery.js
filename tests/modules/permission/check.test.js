// The check() step: catalog gating, public/private/anonymous branches, stale-payload refresh and
// the payload it provides to downstream handlers.

import { describe, expect, spyOn, test } from 'bun:test';

import { HttpError } from '#lib/errors';
import { markUnauthenticated } from '#modules/permission';

import {
  createCatalog,
  createCheckContext,
  createPermissionFixture,
} from './permission.fixture.js';

describe('module "permission" - check step', () => {
  const { createOpenPermission } = createPermissionFixture();

  async function createGrantedPermission({ route, node = 'private', user = 'u_1' } = {}) {
    const permission = await createOpenPermission();
    const granted = await permission.createNode({ name: node, apis: [`GET:${route}`] });
    const role = await permission.createRole({ name: `${node}-role`, grants: [granted.id] });
    await permission.upsertUser(user, { roles: [role.id] });
    permission.refreshCatalog(createCatalog(`GET:${route}`));
    return { permission, role, node: granted, payload: await permission.resolvePermissions(user) };
  }

  test('checks a catalogued endpoint using a supplied payload reader', async () => {
    const { permission, payload } = await createGrantedPermission({ route: '/private' });
    const { context, reached } = createCheckContext('/private');
    await permission.check({ read: () => payload })(context);
    expect(reached()).toBe(true);
  });

  test('warns and denies an endpoint outside the catalog', async () => {
    const permission = await createOpenPermission();
    permission.refreshCatalog(createCatalog('GET:/known'));
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        permission.check({ read: () => undefined })(createCheckContext('/unknown').context),
      ).rejects.toBeInstanceOf(HttpError);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('allows public endpoints before inspecting an unauthenticated marker', async () => {
    const permission = await createOpenPermission();
    await permission.createNode({ name: 'public', apis: ['GET:/open'] });
    permission.refreshCatalog(createCatalog('GET:/open'));
    const { context, reached } = createCheckContext('/open');
    markUnauthenticated(context);
    await permission.check({ read: () => undefined })(context);
    expect(reached()).toBe(true);
  });

  test('denies unauthenticated non-public requests and missing routes', async () => {
    const permission = await createOpenPermission();
    permission.refreshCatalog(createCatalog('GET:/private'));
    const { context } = createCheckContext('/private');
    markUnauthenticated(context);
    await expect(permission.check({ read: () => undefined })(context)).rejects.toBeInstanceOf(
      HttpError,
    );
    await expect(
      permission.check({ read: () => undefined })({ provide() {}, steps: { next() {} } }),
    ).rejects.toBeInstanceOf(HttpError);
  });

  test('runs a stale-payload refresh once for concurrent checks of one user', async () => {
    const { permission, payload: stale } = await createGrantedPermission({
      route: '/single',
      node: 'single',
      user: 'single-user',
    });
    await permission.createNode({ name: 'epoch-bump', apis: [] });
    const resolve = spyOn(permission, 'resolvePermissions');
    try {
      const step = permission.check({ read: () => stale, refresh() {} });
      await Promise.all([
        step(createCheckContext('/single').context),
        step(createCheckContext('/single').context),
      ]);
      expect(resolve).toHaveBeenCalledTimes(1);
    } finally {
      resolve.mockRestore();
    }
  });

  test('fails closed when a stale payload refresher throws', async () => {
    const { permission, payload: stale } = await createGrantedPermission({
      route: '/refresh-deny',
      node: 'refresh-deny',
      user: 'refresh-deny-user',
    });
    await permission.createNode({ name: 'refresh-deny-bump', apis: [] });
    await expect(
      permission.check({
        read: () => stale,
        refresh() {
          throw new Error('no');
        },
      })(createCheckContext('/refresh-deny').context),
    ).rejects.toThrow('no');
  });

  test('allows stale grace only when the stale payload grants the endpoint', async () => {
    const { permission, payload: stale } = await createGrantedPermission({
      route: '/refresh-grace',
      node: 'refresh-grace',
      user: 'refresh-grace-user',
    });
    await permission.createNode({ name: 'refresh-grace-bump', apis: [] });
    const { context, reached } = createCheckContext('/refresh-grace');
    await permission.check({
      read: () => stale,
      refresh() {
        throw new Error('no');
      },
      onRefreshError: 'staleGrace',
      staleGraceMs: 60_000,
    })(context);
    expect(reached()).toBe(true);
  });

  test('refreshes different stale users independently', async () => {
    const { permission, role, payload } = await createGrantedPermission({
      route: '/parallel',
      node: 'parallel',
      user: 'parallel-a',
    });
    await permission.upsertUser('parallel-b', { roles: [role.id] });
    const staleB = await permission.resolvePermissions('parallel-b');
    await permission.createNode({ name: 'parallel-bump', apis: [] });
    const resolved = spyOn(permission, 'resolvePermissions');
    try {
      const step = permission.check({
        read: (context) => (context.user === 'a' ? payload : staleB),
        refresh() {},
      });
      await Promise.all([
        step(createCheckContext('/parallel', { user: 'a' }).context),
        step(createCheckContext('/parallel', { user: 'b' }).context),
      ]);
      expect(resolved).toHaveBeenCalledTimes(2);
      expect(resolved).toHaveBeenCalledWith('parallel-a');
      expect(resolved).toHaveBeenCalledWith('parallel-b');
    } finally {
      resolved.mockRestore();
    }
  });

  test('warns and denies a stale endpoint after catalog refresh', async () => {
    const permission = await createOpenPermission();
    let routes = [{ method: 'GET', path: '/stale' }];
    permission.refreshCatalog({
      getAllRoutes() {
        return routes;
      },
    });
    routes = [];
    expect(() => permission.refreshCatalog()).toThrow('empty');
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        permission.check({ read: () => undefined })(createCheckContext('/stale').context),
      ).rejects.toBeInstanceOf(HttpError);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('denies access when a supplied payload has an incompatible version or missing fields', async () => {
    const permission = await createOpenPermission();
    permission.refreshCatalog(createCatalog('GET:/shape'));
    const context = () => createCheckContext('/shape').context;
    await expect(
      permission.check({
        read: () => ({
          version: 2,
          userId: 'x',
          issuedAt: 0,
          epoch: 0,
          roles: [],
          scopes: [],
          apis: [],
          conditions: [],
        }),
      })(context()),
    ).rejects.toBeInstanceOf(HttpError);
    await expect(
      permission.check({ read: () => ({ version: 1, userId: 'x' }) })(context()),
    ).rejects.toBeInstanceOf(HttpError);
    await expect(
      permission.check({
        read: () => ({ version: 1, userId: 'x', issuedAt: 0, epoch: 0, roles: 'x', scopes: [] }),
      })(context()),
    ).rejects.toBeInstanceOf(HttpError);
  });

  test('denies by default when staleGraceMs is not configured even with onRefreshError staleGrace', async () => {
    const { permission, payload: stale } = await createGrantedPermission({
      route: '/grace-disabled',
      node: 'grace-disabled',
      user: 'grace-disabled-user',
    });
    await permission.createNode({ name: 'grace-disabled-bump', apis: [] });
    await expect(
      permission.check({
        read: () => stale,
        refresh() {
          throw new Error('no');
        },
        onRefreshError: 'staleGrace',
      })(createCheckContext('/grace-disabled').context),
    ).rejects.toThrow('no');
  });

  test('denies once the stale grace window elapses even when onRefreshError is staleGrace', async () => {
    let clock = 0;
    const permission = await createOpenPermission({ now: () => clock });
    const node = await permission.createNode({
      name: 'grace-timeout',
      apis: ['GET:/grace-timeout'],
    });
    const role = await permission.createRole({ name: 'grace-timeout-role', grants: [node.id] });
    await permission.upsertUser('grace-timeout-user', { roles: [role.id] });
    const stale = await permission.resolvePermissions('grace-timeout-user');
    await permission.createNode({ name: 'grace-timeout-bump', apis: [] });
    permission.refreshCatalog(createCatalog('GET:/grace-timeout'));
    clock += 10_000;
    await expect(
      permission.check({
        read: () => stale,
        refresh() {
          throw new Error('no');
        },
        onRefreshError: 'staleGrace',
        staleGraceMs: 1000,
      })(createCheckContext('/grace-timeout').context),
    ).rejects.toThrow('no');
  });
});
