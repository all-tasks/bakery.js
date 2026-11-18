import { describe, expect, test, vi } from 'vitest';

import { Node, Router } from '#modules/router';
import { Node as LegacyNode, Router as LegacyRouter } from '#modules/router-legacy';

const step = () => {};
const otherStep = () => {};

function buildNode(NodeClass) {
  const node = new NodeClass('root');
  node.addParams('rootParam');
  node.addSteps(step);
  node.addNode(':id', otherStep).addRoute('GET', 'GET:/root/:id');
  node.addRoute('POST', 'POST:/root');
  return node;
}

function buildRouter(RouterClass) {
  const router = new RouterClass();
  router.addGlobalSteps(step);
  router.GET('/users/:id', step);
  router.POST('/users', otherStep);
  return router;
}

describe('module "router" - class "Node" snapshot cache', async () => {
  test('reuses one frozen view per container within a version', async () => {
    const node = new Node(':id');

    for (const collection of ['params', 'steps', 'nodes', 'routes']) {
      const view = node[collection];

      expect(node[collection]).toBe(view);
      expect(Object.isFrozen(view)).toBe(true);
    }

    expect(Object.isFrozen(node.meta)).toBe(true);
  });
  test('invalidates each container independently', async () => {
    const node = new Node('root');

    const nodesView = node.nodes;
    node.addSteps(step);
    expect(node.nodes).toBe(nodesView);

    const stepsView = node.steps;
    node.addRoute('GET', 'GET:/root');
    expect(node.steps).toBe(stepsView);

    const routesView = node.routes;
    node.addParams('rootParam');
    expect(node.routes).toBe(routesView);

    const paramsView = node.params;
    node.addNode(':id');
    expect(node.params).toBe(paramsView);
  });
  test('refreshes the written container after a successful write', async () => {
    const node = new Node('root');

    const nodesView = node.nodes;
    const child = node.addNode(':id');
    expect(nodesView).toEqual({});
    expect(node.nodes).not.toBe(nodesView);
    expect(node.nodes[':param']).toBe(child);

    // Reusing an existing child must not invalidate the parent's `nodes` view.
    const reusedNodesView = node.nodes;
    node.addNode(':id');
    expect(node.nodes).toBe(reusedNodesView);

    const routesView = node.routes;
    const route = node.addRoute('GET', 'GET:/root');
    expect(routesView).toEqual({});
    expect(node.routes).not.toBe(routesView);
    expect(node.routes.GET).toBe(route);

    const paramsView = node.params;
    node.addParams(':extra');
    expect(paramsView).toEqual([]);
    expect(node.params).toEqual(['extra']);

    const stepsView = node.steps;
    node.addSteps(step);
    expect(stepsView).toEqual([]);
    expect(node.steps).toEqual([step]);
  });
  test('keeps a committed param prefix visible when a later param is rejected', async () => {
    const node = new Node(':id');

    expect(() => node.addParams('extra', '@')).toThrow(TypeError);
    expect(node.params).toEqual(['id', 'extra']);

    const before = node.params;
    expect(() => node.addParams('third', true)).toThrow(TypeError);
    expect(node.params).not.toBe(before);
    expect(node.params).toEqual(['id', 'extra', 'third']);
  });
  test('merges children, routes, params and steps without rewriting old views', async () => {
    const target = new Node('root');
    const retained = target.addRoute('GET', 'GET:/');
    const targetParam = target.addNode(':left');

    const source = new Node('root');
    source.addParams('rootAlias');
    source.addSteps(step);
    source.addRoute('GET', 'GET:/');
    const added = source.addRoute('POST', 'POST:/');
    source.addNode(':right', otherStep).addRoute('GET', 'GET:/:right');
    source.addNode('new');

    const views = {
      nodes: target.nodes,
      routes: target.routes,
      params: target.params,
      steps: target.steps,
      childParams: targetParam.params,
    };

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      target.mergeNode(source);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }

    expect(target.nodes.new).toBe(source.nodes.new);
    expect(target.routes.GET).toBe(retained);
    expect(target.routes.POST).toBe(added);
    expect(target.params).toEqual(['rootAlias']);
    expect(target.steps).toEqual([step]);
    expect(targetParam.params).toEqual(['left', 'right']);
    expect(targetParam.steps).toEqual([otherStep]);
    expect(targetParam.routes.GET).toBeDefined();

    expect(views.nodes.new).toBeUndefined();
    expect(views.routes.POST).toBeUndefined();
    expect(views.params).toEqual([]);
    expect(views.steps).toEqual([]);
    expect(views.childParams).toEqual(['left']);
  });
  test('merges a router tree without invalidating cached ancestor views', async () => {
    const target = new Router();
    const source = new Router();
    const route = source.GET('/shared/:id');
    target.merge(source);

    const targetNodesView = target.routeTree.nodes;
    const sourceNodesView = source.routeTree.nodes;
    const shared = targetNodesView.shared;
    expect(shared).toBe(sourceNodesView.shared);

    const sharedNodesView = shared.nodes;
    source.GET('/shared/next');
    expect(shared.nodes.next.routes.GET).toBeDefined();
    expect(sharedNodesView.next).toBeUndefined();
    expect(target.routeTree.nodes).toBe(targetNodesView);
    expect(source.routeTree.nodes).toBe(sourceNodesView);

    const paramRoute = shared.nodes[':param'].routes.GET;
    const routeStepsView = paramRoute.steps;
    route.addSteps(step);
    expect(paramRoute.steps).toEqual([step]);
    expect(routeStepsView).toEqual([]);

    source.GET('/sourceOnly');
    expect(target.routeTree.nodes.sourceOnly).toBeUndefined();
  });
  test('merges a Proxy-wrapped scion like the legacy implementation', async () => {
    const target = new Node('root');
    const source = new Node('root');
    source.addParams('id');
    source.addSteps(step);
    source.addRoute('GET', 'GET:/');
    source.addNode(':id');

    expect(() => target.mergeNode(new Proxy(source, {}))).not.toThrow();

    expect(target.params).toEqual(['id']);
    expect(target.steps).toEqual([step]);
    expect(target.routes.GET).toBe(source.routes.GET);
    expect(target.nodes[':param']).toBe(source.nodes[':param']);
  });
  test('merging many children materializes views linearly', async () => {
    const target = new Node('root');
    const source = new Node('root');
    for (let index = 0; index < 500; index += 1) {
      source.addNode(`child${index}`);
    }

    // Count materialized frozen views rather than wall-clock time: a copy-on-read target would
    // re-freeze its growing `nodes` map inside every iteration (one call per child).
    const freeze = vi.spyOn(Object, 'freeze');
    try {
      target.mergeNode(source);
      expect(Object.keys(target.nodes).length).toBe(500);
      expect(freeze.mock.calls.length).toBeLessThan(50);
    } finally {
      freeze.mockRestore();
    }
  });
  test('exposes a readonly, shallow-frozen "meta" namespace', async () => {
    const node = new Node('users');
    const meta = { resource: 'users' };

    expect(node.meta).toEqual({});
    expect(node.updateMeta(meta)).toBe(node);
    expect(node.meta).toEqual({ resource: 'users' });
    expect(node.meta).not.toBe(meta);
    expect(Object.isFrozen(node.meta)).toBe(true);

    node.updateMeta({ tag: 'user' });
    expect(node.meta).toEqual({ resource: 'users', tag: 'user' });

    for (const invalid of [null, [], 'x', 1, undefined]) {
      expect(() => node.updateMeta(invalid)).toThrow(TypeError);
    }
    expect(() => {
      node.meta = {};
    }).toThrow();
    expect(Reflect.deleteProperty(node, 'meta')).toBe(false);
  });
  test('does not expose internal mutable accessors', async () => {
    const node = new Node('users');

    for (const name of ['child', 'routeMap', 'stepList', 'match']) {
      expect(name in node).toBe(false);
    }

    expect(node instanceof Node).toBe(true);
  });
  test('serializes like the legacy Node, keeping "meta" out of enumeration', async () => {
    const node = buildNode(Node);
    const legacyNode = buildNode(LegacyNode);

    expect(JSON.stringify(node)).toBe(JSON.stringify(legacyNode));
    expect(node.toString()).toBe(legacyNode.toString());
    expect(node.toString(null, 2)).toBe(legacyNode.toString(null, 2));
    expect(Object.keys(node)).toEqual(Object.keys(legacyNode));
    expect(Object.getOwnPropertyDescriptor(node, 'meta')).toMatchObject({
      enumerable: false,
      configurable: false,
    });

    const router = buildRouter(Router);
    const legacyRouter = buildRouter(LegacyRouter);
    expect(JSON.stringify(router)).toBe(JSON.stringify(legacyRouter));
  });
  test('documents the cached-view identity tradeoff for identity-sensitive replacers', async () => {
    const serialize = (NodeClass) => {
      const node = new NodeClass('root');
      const seen = new WeakSet();

      return JSON.stringify([node, node], (_key, value) => {
        if (Array.isArray(value)) {
          if (seen.has(value)) return 'duplicate-array';
          seen.add(value);
        }
        return value;
      });
    };

    expect(serialize(LegacyNode)).not.toContain('duplicate-array');
    expect(serialize(Node)).toContain('duplicate-array');
  });
});
