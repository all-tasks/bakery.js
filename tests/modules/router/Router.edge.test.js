import { describe, expect, test, vi } from 'vitest';

import { createFetchHandler } from '#lib/fetchHandler';
import { Node, Route, Router } from '#modules/router';
import validateArgument from '../../../modules/router/validateArgument.ts';

const handlerFor = (router) => createFetchHandler([router.routing()], {});

describe('module "router" - uncovered edge paths', async () => {
  test('covers 404 and 405 through the real pipeline', async () => {
    const router = new Router();
    router.GET('/ok', async function ok() {
      this.response.body = 'ok';
      return this.steps.next();
    });
    const handler = handlerFor(router);

    expect((await handler(new Request('http://localhost/missing'))).status).toBe(404);
    expect((await handler(new Request('http://localhost/ok', { method: 'POST' }))).status).toBe(
      405,
    );
  });

  test('warns when a param is overwritten by a deeper param with the same name', async () => {
    const router = new Router();
    router.GET('/a/:id/b/:id', async function nested() {});
    const context = {
      request: { method: 'GET', path: '/a/1/b/2' },
      response: { status: 0 },
      steps: { next: vi.fn(), after: vi.fn() },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      router.routing().apply(context);
      expect(warn).toHaveBeenCalledWith('param id already exists, will be overwritten');
    } finally {
      warn.mockRestore();
    }
  });

  test('covers the routing() failure path', async () => {
    const router = new Router();
    const context = {
      response: { status: 0 },
      steps: { next: vi.fn(), after: vi.fn() },
    };
    Object.defineProperty(context, 'request', {
      get() {
        throw new Error('boom');
      },
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(Promise.resolve(router.routing().apply(context))).rejects.toThrow('boom');
      expect(error).toHaveBeenCalledWith('routing error: boom');
    } finally {
      error.mockRestore();
    }
  });

  test('covers the routing() failure path with a non-Error throw', async () => {
    const router = new Router();
    const context = {
      response: { status: 0 },
      steps: { next: vi.fn(), after: vi.fn() },
    };
    Object.defineProperty(context, 'request', {
      get() {
        throw 'string boom';
      },
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(Promise.resolve(router.routing().apply(context))).rejects.toBe('string boom');
      expect(error).toHaveBeenCalledWith('routing error: string boom');
    } finally {
      error.mockRestore();
    }
  });

  test('covers step-map getters, empty-step warns and toString', () => {
    const router = new Router({ prefix: '/api' });
    const step = async function step() {};
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      router.addStatusSteps(404, step);
      router.addMethodSteps('GET');
      router.addStatusSteps(404);

      expect(Object.isFrozen(router.statusSteps)).toBe(true);
      expect(router.statusSteps[404]).toEqual([step]);
      expect(warn).toHaveBeenCalledWith('no steps to add');

      const parsed = JSON.parse(router.toString(null, 2));
      expect(parsed.prefix).toBe('/api');
      expect(parsed.methodSteps).toEqual({});
    } finally {
      warn.mockRestore();
    }
  });

  test('supports batch registration', () => {
    const router = new Router();
    const a = async function a() {};
    const b = async function b() {};

    expect(
      router.batch([
        ['GET:/a', a],
        ['POST:/b', b],
      ]),
    ).toBe(router);
    expect(router.getAllRoutes().map((route) => route.path)).toEqual(['GET:/a', 'POST:/b']);
  });

  test('covers Node addSteps empty, wildcard addNode and mergeNode errors', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const node = new Node('users');
      expect(node.addSteps()).toBe(node);
      expect(warn).toHaveBeenCalledWith('no steps to add');

      const wildcard = new Node('*');
      expect(() => wildcard.addNode('child')).toThrow(Error);

      expect(() => new Node('users').mergeNode({})).toThrow(TypeError);

      const scion = new Node('scion');
      const throwing = new Proxy(scion, {
        get(target, property, receiver) {
          if (property === 'params') throw new Error('params exploded');
          return Reflect.get(target, property, receiver);
        },
      });
      expect(() => new Node('target').mergeNode(throwing)).toThrow('params exploded');
      expect(error).toHaveBeenCalledWith('mergeNode error: params exploded');

      const throwingString = new Proxy(scion, {
        get(target, property, receiver) {
          if (property === 'params') throw 'string param failure';
          return Reflect.get(target, property, receiver);
        },
      });
      expect(() => new Node('target').mergeNode(throwingString)).toThrow();
      expect(error).toHaveBeenCalledWith('mergeNode error: string param failure');
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test('reuses an existing child and appends its steps', () => {
    const root = new Node('root');
    const first = async function first() {};
    const second = async function second() {};

    root.addNode('users', first);
    const child = root.addNode('users', second);

    expect(child.steps).toEqual([first, second]);
  });

  test('covers Route empty addSteps, proxy symbol keys and invalid route paths', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const route = new Route('GET', 'GET:/api/users');
      expect(route.addSteps()).toBe(route);
      expect(warn).toHaveBeenCalledWith('no steps to add');
      expect(route.proxy[Symbol('anything')]).toBeUndefined();
      expect(() => Route.parseRoutePath('GET:/api/users?')).toThrow(TypeError);
      expect(() => Route.parseRoutePath(42)).toThrow(TypeError);
      expect(error).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test('covers validateArgument status and statusSteps branches', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => validateArgument.method('ALL')).not.toThrow();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }

    expect(() => validateArgument.status(99)).toThrow(TypeError);
    expect(() => validateArgument.status(600)).toThrow(TypeError);
    expect(() => validateArgument.statusSteps(true)).toThrow(TypeError);
    expect(() => validateArgument.statusSteps({ 404: 'not a step' })).toThrow(TypeError);
  });
});
