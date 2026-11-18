import { createProvidedState } from '#lib/provide';
import type { Step } from '#lib/types';

import Route from './Route.js';
import validateArgument from './validateArgument.js';

type Collection = 'nodes' | 'steps' | 'routes' | 'params';

class Node {
  #segment: string;

  #params: Set<string>;

  #steps: Step[] = [];

  // Null-prototype dictionaries: route segments and method names come from user input, and a
  // plain `{}` would resolve inherited keys such as `constructor` (treated as an existing child)
  // or `__proto__` (an assignment would rewrite the prototype instead of adding a route).
  #nodes: Record<string, Node> = Object.create(null);

  #routes: Record<string, Route> = Object.create(null);

  // Per-container version counters: a write to one container must not invalidate the cached
  // views of the other containers, so `Router.routing()` keeps hitting the same `nodes` snapshot
  // on the hot path even when, say, a method step was added at runtime.
  #versions: Record<Collection, number> = { nodes: 0, steps: 0, routes: 0, params: 0 };

  #snapshots = new Map<Collection, { version: number; value: unknown }>();

  #metaState = createProvidedState<Record<string, unknown>>({}, 'meta');

  constructor(segment: string, ...steps: Step[]) {
    validateArgument.all({ segment, steps });

    const param = segment.match(/^:([\w-.]+)$/)?.[1];

    this.#segment = param === undefined ? segment : ':param';

    this.#params = new Set(param === undefined ? [] : [param]);

    if (steps.length) this.#steps.push(...steps);

    Object.defineProperties(this, {
      segment: {
        enumerable: true,
        writable: false,
        value: this.#segment,
      },
      params: {
        enumerable: true,
        get: () => this.#view('params', () => [...this.#params]),
      },
      steps: {
        enumerable: true,
        get: () => this.#view('steps', () => [...this.#steps]),
      },
      nodes: {
        enumerable: true,
        get: () => this.#view('nodes', () => this.#dictionary(this.#nodes)),
      },
      routes: {
        enumerable: true,
        get: () => this.#view('routes', () => this.#dictionary(this.#routes)),
      },
      // Unlike `Route.meta`, `Node.meta` stays non-enumerable on purpose: `Node` enumerates its
      // data through `JSON.stringify`/`toString()`, and those outputs are part of the public
      // contract (the existing `Node#toString()` test pins the exact field order and shape). A
      // non-enumerable accessor adds the resource-level extension point without changing the
      // serialized form of a node or of a whole route tree.
      meta: {
        enumerable: false,
        get: () => this.#metaState.getView(),
      },
    });
  }

  // `declare` keeps these out of the emitted class body: the runtime properties are created by
  // `Object.defineProperties` above, and a real field declaration would pre-create them as
  // configurable, letting `delete node.params` tear down the readonly view.
  declare readonly segment: string;
  declare readonly params: string[];
  declare readonly steps: Step[];
  declare readonly nodes: Record<string, Node>;
  declare readonly routes: Record<string, Route>;
  declare readonly meta: Readonly<Record<string, unknown>>;

  // Versioned lazy frozen snapshot: the public getters keep returning immutable, shallow-frozen
  // views, but each view is materialized and frozen once per write to its own container instead
  // of once per read. That preserves the original immutability contract (a view never changes
  // after it was handed out) while taking the copy+freeze cost off the per-request path.
  #view<T>(collection: Collection, render: () => T): T {
    const cached = this.#snapshots.get(collection);

    if (cached !== undefined && cached.version === this.#versions[collection]) {
      return cached.value as T;
    }

    const value = Object.freeze(render()) as T;

    this.#snapshots.set(collection, { version: this.#versions[collection], value });

    return value;
  }

  #touch(collection: Collection): void {
    this.#versions[collection] += 1;
  }

  // Public dictionary views keep the null prototype of the private maps, so keys like
  // `constructor` or `__proto__` stay plain data instead of resolving to inherited members.
  #dictionary<T>(source: Record<string, T>): Record<string, T> {
    const view = Object.create(null) as Record<string, T>;

    for (const [key, value] of Object.entries(source)) {
      view[key] = value;
    }

    return view;
  }

  addParams(...params: string[]): Node {
    if (params.length === 0) {
      console.warn('no params to add');
      return this;
    }

    params.forEach((param) => {
      // The capture group is the single source of truth: it already strips the optional
      // leading colon. Slicing the raw argument instead mangles bare names ("id" -> "d"),
      // which is exactly what addNode/mergeNode pass in from `node.params`.
      const name = typeof param === 'string' ? param.match(/^:?([\w-.]+)$/)?.[1] : undefined;

      if (name === undefined) {
        throw new TypeError('param must be string and match /^:?([\\w-.]+)$/ pattern');
      }

      this.#params.add(name);

      // Invalidate right after each accepted param: a later argument may throw, and the params
      // committed before it must still be visible on the next read (same partial-write semantics
      // as the copy-on-read getter, which observed the live set).
      this.#touch('params');
    });

    return this;
  }

  addSteps(...steps: Step[]): Node {
    if (steps.length === 0) {
      console.warn('no steps to add');
      return this;
    }

    validateArgument.steps(steps);

    this.#steps.push(...steps);

    this.#touch('steps');

    return this;
  }

  addNode(segment: string, ...steps: Step[]): Node {
    if (this.#segment === '*') {
      throw new Error('wildcard node cannot have sub-nodes');
    }

    // validate argument in new Node

    const newNode = new Node(segment, ...steps);

    segment = newNode.segment;

    if (this.#nodes[segment] === undefined) {
      this.#nodes[segment] = newNode;

      this.#touch('nodes');

      return newNode;
    }

    if (newNode.params.length) {
      this.#nodes[segment].addParams(...newNode.params);
    }

    if (steps.length) {
      this.#nodes[segment].addSteps(...steps);
    }

    return this.#nodes[segment];
  }

  mergeNode(scion: Node): Node {
    if (!(scion instanceof Node)) {
      throw new TypeError('scion must be an instance of Node');
    }
    try {
      // Read each scion container once through its public getter. The getters are cached views, so
      // this is cheap, and going through them keeps a Proxy-wrapped scion working (private fields
      // cannot be read through a Proxy). The target side reads its own maps directly: reading
      // `this.nodes` in the loop would re-materialize the child table per entry (quadratic).
      const scionParams = scion.params;
      const scionSteps = scion.steps;
      const scionNodes = scion.nodes;
      const scionRoutes = scion.routes;

      if (scionParams.length) this.addParams(...scionParams);

      if (scionSteps.length) this.addSteps(...scionSteps);

      Object.entries(scionNodes).forEach(([segment, node]) => {
        if (this.#nodes[segment] === undefined) {
          this.#nodes[segment] = node;

          this.#touch('nodes');
        } else {
          this.#nodes[segment].mergeNode(node);
        }
      });

      Object.entries(scionRoutes).forEach(([method, route]) => {
        if (this.#routes[method] === undefined) {
          this.#routes[method] = route;

          this.#touch('routes');
        } else {
          console.warn(
            `method [${method}] already exists in node [${this.segment}], merging method will be ignored`,
          );
        }
      });
    } catch (error) {
      console.error(`mergeNode error: ${error instanceof Error ? error.message : error}`);
      throw error;
    }

    return this;
  }

  addRoute(method: string, path: string, ...steps: Step[]): Route {
    // validate argument in new Route

    method = method.toUpperCase();

    if (this.#routes[method] !== undefined) {
      throw new Error(`method [${method}] already exists`);
    }

    this.#routes[method] = new Route(method, path, ...steps);

    this.#touch('routes');

    return this.#routes[method];
  }

  updateMeta(meta: unknown) {
    if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
      throw new TypeError('meta must be an object');
    }

    this.#metaState.update(meta as Record<string, unknown>);

    return this;
  }

  toString(replacer?: Parameters<typeof JSON.stringify>[1], space?: number): string {
    return JSON.stringify(this, replacer, space);
  }
}

export default Node;
