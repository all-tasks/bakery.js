import { describe, expect, test } from 'vitest';

import { createFetchHandler } from '#lib/fetchHandler';
import { Route, Router } from '#modules/router';

const handlerFor = (router) => createFetchHandler([router.routing()], {});

describe('module "router" - regression (prototype safety, step caches, real pipeline)', async () => {
  test('registers paths that collide with Object.prototype members', async () => {
    const router = new Router();
    const step = async function step() {
      this.response.body = 'ok';
      return this.steps.next();
    };

    expect(() => {
      router.addRoute('GET:/constructor', step);
      router.addRoute('GET:/__proto__', step);
    }).not.toThrow();

    const handler = handlerFor(router);

    for (const path of ['/constructor', '/__proto__']) {
      const res = await handler(new Request(`http://localhost${path}`));
      expect(res.status).toBe(200);
    }

    expect({}.polluted).toBeUndefined();
  });

  test('keeps node and route dictionaries null-prototype', () => {
    const router = new Router();
    const root = router.routeTree;

    expect(Object.getPrototypeOf(root.nodes)).toBeNull();
    expect(root.nodes.constructor).toBeUndefined();
    expect(root.nodes.toString).toBeUndefined();

    router.addRoute('GET:/__proto__', async function noop() {});

    expect(Object.hasOwn(root.nodes, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(root.routes)).toBeNull();
  });

  test('keeps a :__proto__ param as a null-prototype own key', async () => {
    const router = new Router();
    let captured;

    router.addRoute('GET:/users/:__proto__', async function user() {
      captured = this.request.params;
      this.response.body = 'ok';
      return this.steps.next();
    });

    const res = await handlerFor(router)(new Request('http://localhost/users/42'));

    expect(res.status).toBe(200);
    expect(Object.getPrototypeOf(captured)).toBeNull();
    expect(Object.hasOwn(captured, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(captured, '__proto__')?.value).toBe('42');
    expect({}.polluted).toBeUndefined();
  });

  test('invalidates the methodSteps view and routing() sees later additions', async () => {
    const router = new Router();
    router.addRoute('GET:/late', async function route() {
      this.response.body = 'ok';
      return this.steps.next();
    });
    const handler = handlerFor(router); // routing() is created before addMethodSteps()
    const before = router.methodSteps;
    const methodStep = async function late() {
      this.response.headers.set('x-late-method-step', '1');
      await this.steps.next();
    };

    router.addMethodSteps('GET', methodStep);

    expect(router.methodSteps).not.toBe(before);
    expect(router.methodSteps.GET).toContain(methodStep);

    const res = await handler(new Request('http://localhost/late'));

    expect(res.status).toBe(200);
    expect(res.headers.get('x-late-method-step')).toBe('1');
  });

  test('accepts function-bearing constructor options', () => {
    const methodStep = async function methodStep() {};
    const statusStep = async function statusStep() {};

    expect(() => new Router({ methodSteps: { GET: [methodStep] } })).not.toThrow();
    expect(() => new Router({ statusSteps: { 404: [statusStep] } })).not.toThrow();

    const external = [methodStep];
    const router = new Router({ methodSteps: { GET: external } });
    external.push(async function externalStep() {});

    expect(router.methodSteps.GET).toHaveLength(1);
    expect(router.methodSteps.GET[0]).toBe(methodStep);
    expect(() => new Router({ statusSteps: { 99: [statusStep] } })).toThrow(TypeError);
  });

  test('serves a route registered without steps through the real pipeline', async () => {
    const router = new Router();
    router.addRoute('GET:/empty');

    const res = await handlerFor(router)(new Request('http://localhost/empty'));

    expect(res.status).toBe(200);
  });

  test('keeps nested meta content in Route.toString()', () => {
    const route = new Route('GET', 'GET:/api/users');
    route.updateMeta({ title: 'users', nested: { archived: true } });

    expect(JSON.parse(route.toString())).toEqual({
      method: 'GET',
      path: 'GET:/api/users',
      meta: { title: 'users', nested: { archived: true } },
    });
    expect(route.toString(2)).toContain('"title": "users"');
  });
});
