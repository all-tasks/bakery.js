// Endpoint key normalization, the route catalog, the catalog-miss warning limiter (P2-1) and the
// cached public-node API set (P1-3).

import { describe, expect, spyOn, test } from 'bun:test';

import { normalizeEndpointKey } from '#modules/permission';

import {
  createCatalog,
  createCheckContext,
  createPermissionFixture,
  interceptData,
} from './permission.fixture.js';

describe('module "permission" - catalog', () => {
  const { createOpenPermission, createPermission } = createPermissionFixture();

  test('normalizes router parameter paths', () => {
    expect(normalizeEndpointKey('get', '/admin//users/:userId/')).toBe('GET:/admin/users/:param');
  });

  test('normalizes method, empty segments, and route-shaped paths', () => {
    expect(normalizeEndpointKey('post', '//users///:id')).toBe('POST:/users/:param');
    expect(normalizeEndpointKey('GET', 'GET:/health')).toBe('GET:/health');
    expect(() => normalizeEndpointKey('', '/health')).toThrow(TypeError);
    expect(() => normalizeEndpointKey('GET', 'health')).toThrow(TypeError);
  });

  test('rejects an empty endpoint catalog and refreshes after routes are added', () => {
    const permission = createPermission();
    const router = createCatalog();
    expect(() => permission.refreshCatalog(router)).toThrow('empty');
    router.route('GET:/after-refresh');
    expect(permission.refreshCatalog()).toBe(permission);
  });

  test('warns once per endpoint key per window while denying every request', async () => {
    let clock = 0;
    const permission = await createOpenPermission({ now: () => clock, catalogWarnWindowMs: 1000 });
    permission.refreshCatalog(createCatalog('GET:/known'));
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const unknown = () => createCheckContext('/unknown').context;
    const other = () => createCheckContext('/also-unknown').context;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(permission.check({ read: () => undefined })(unknown())).rejects.toMatchObject({
          status: 403,
        });
      }
      expect(warn).toHaveBeenCalledTimes(1); // one key, three requests, one warning
      await expect(permission.check({ read: () => undefined })(other())).rejects.toMatchObject({
        status: 403,
      });
      expect(warn).toHaveBeenCalledTimes(2); // a different key gets its own warning
      clock += 1000; // window elapsed
      await expect(permission.check({ read: () => undefined })(unknown())).rejects.toMatchObject({
        status: 403,
      });
      expect(warn).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
    }
  });
  test('serves repeated public checks within one TTL from cache: one read, zero epoch reads', async () => {
    let clock = 0;
    let publicReads = 0;
    let epochReads = 0;
    const permission = await createOpenPermission({ now: () => clock, cacheTtl: 1000 }, (data) =>
      interceptData(data, {
        node: {
          findOne: (original, query) => {
            if (query?.where?.name === 'public') publicReads += 1;
            return original(query);
          },
        },
        state: {
          findOne: (original, query) => {
            if (query?.where?.name === 'authzEpoch') epochReads += 1;
            return original(query);
          },
        },
      }),
    );
    await permission.createNode({ name: 'public', apis: ['GET:/open'] });
    permission.refreshCatalog(createCatalog('GET:/open'));
    publicReads = 0;
    epochReads = 0; // the createNode above advances the epoch; this test measures the checks

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { context, reached } = createCheckContext('/open');
      await permission.check({ read: () => undefined })(context);
      expect(reached()).toBe(true);
    }
    expect(publicReads).toBe(1);
    expect(epochReads).toBe(0);
    clock += 2000; // TTL elapsed - the set is read again
    await permission.check({ read: () => undefined })(createCheckContext('/open').context);
    expect(publicReads).toBe(2);
    expect(epochReads).toBe(0);
  });

  test('invalidates the public API cache after an authorization write', async () => {
    const clock = 0;
    let publicReads = 0;
    const permission = await createOpenPermission({ now: () => clock, cacheTtl: 5000 }, (data) =>
      interceptData(data, {
        node: {
          findOne: (original, query) => {
            if (query?.where?.name === 'public') publicReads += 1;
            return original(query);
          },
        },
      }),
    );
    const publicNode = await permission.createNode({ name: 'public', apis: ['GET:/one'] });
    permission.refreshCatalog(createCatalog('GET:/one', 'GET:/two'));
    await permission.check({ read: () => undefined })(createCheckContext('/one').context);
    publicReads = 0; // the warm-up read above is setup, not what this test measures

    await permission.setNodeApis(publicNode.id, ['GET:/two']);
    await expect(
      permission.check({ read: () => undefined })(createCheckContext('/one').context),
    ).rejects.toMatchObject({ status: 403 });
    expect(publicReads).toBe(1); // the write forced a re-read
    const { context, reached } = createCheckContext('/two');
    await permission.check({ read: () => undefined })(context);
    expect(reached()).toBe(true);
    expect(publicReads).toBe(1); // and the refreshed set is cached again
  });

  test('invalidates the public API cache on refreshCatalog', async () => {
    const clock = 0;
    let publicReads = 0;
    const permission = await createOpenPermission({ now: () => clock, cacheTtl: 5000 }, (data) =>
      interceptData(data, {
        node: {
          findOne: (original, query) => {
            if (query?.where?.name === 'public') publicReads += 1;
            return original(query);
          },
        },
      }),
    );
    await permission.createNode({ name: 'public', apis: ['GET:/open'] });
    permission.refreshCatalog(createCatalog('GET:/open'));
    await permission.check({ read: () => undefined })(createCheckContext('/open').context);
    publicReads = 0; // warm from the check above; refreshCatalog is what this test measures

    permission.refreshCatalog(createCatalog('GET:/open', 'GET:/other'));
    await permission.check({ read: () => undefined })(createCheckContext('/open').context);
    expect(publicReads).toBe(1); // refreshCatalog dropped the cached set
    await permission.check({ read: () => undefined })(createCheckContext('/open').context);
    expect(publicReads).toBe(1); // and it is cached again
  });
});
