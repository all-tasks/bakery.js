// The payload a successful check() provides on a *real* Context (D32): the anonymous shape for
// unauthenticated public requests, and the resolved payload for an authorized private request.

import { describe, expect, test } from 'bun:test';

import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import { markUnauthenticated } from '#modules/permission';

import { createCatalog, createPermissionFixture } from './permission.fixture.js';

describe('module "permission" - provide', () => {
  const { createOpenPermission } = createPermissionFixture();

  async function createGrantedPermission({ route, node, user }) {
    const permission = await createOpenPermission();
    const granted = await permission.createNode({ name: node, apis: [`GET:${route}`] });
    const role = await permission.createRole({ name: `${node}-role`, grants: [granted.id] });
    await permission.upsertUser(user, { roles: [role.id] });
    permission.refreshCatalog(createCatalog(`GET:${route}`));
    return { permission, payload: await permission.resolvePermissions(user) };
  }

  test('provides an anonymous immutable payload for unauthenticated public requests on a real context', async () => {
    const permission = await createOpenPermission();
    await permission.createNode({ name: 'public', apis: ['GET:/open-real'] });
    permission.refreshCatalog(createCatalog('GET:/open-real'));
    const context = createContext(new Request('http://test.local/open-real'));
    context.route = { method: 'GET', path: '/open-real' };
    markUnauthenticated(context);
    let reached = false;
    await runSteps(
      [
        permission.check(),
        () => {
          reached = true;
        },
      ],
      context,
    );
    expect(reached).toBe(true);
    const { payload } = context.permission;
    expect(payload.version).toBe(1);
    expect(payload.userId).toBe('');
    expect(payload.apis).toEqual(['GET:/open-real']);
    expect(Object.isFrozen(payload)).toBe(true);
    expect(Object.isFrozen(payload.apis)).toBe(true);
  });

  test('provides the resolved payload for an authorized private request on a real context', async () => {
    const { permission, payload } = await createGrantedPermission({
      route: '/private-real',
      node: 'private-real',
      user: 'private-real-user',
    });
    const context = createContext(new Request('http://test.local/private-real'));
    context.route = { method: 'GET', path: '/private-real' };
    let reached = false;
    await runSteps(
      [
        permission.check({ read: () => payload }),
        () => {
          reached = true;
        },
      ],
      context,
    );
    expect(reached).toBe(true);
    expect(context.permission.payload.apis).toEqual(['GET:/private-real']);
    expect(Object.isFrozen(context.permission.payload)).toBe(true);
  });
});
