import type { Step } from '#lib/types';

import Route from './Route.js';
import validateArgument from './validateArgument.js';

class Node {
  #segment: string;

  #params: Set<string>;

  #steps: Step[] = [];

  #nodes: Record<string, Node> = {};

  #routes: Record<string, Route> = {};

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
        get: () => Object.freeze([...this.#params]),
      },
      steps: {
        enumerable: true,
        get: () => Object.freeze([...this.#steps]),
      },
      nodes: {
        enumerable: true,
        get: () => Object.freeze({ ...this.#nodes }),
      },
      routes: {
        enumerable: true,
        get: () => Object.freeze({ ...this.#routes }),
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
      if (scion.params.length) this.addParams(...scion.params);

      if (scion.steps.length) this.addSteps(...scion.steps);

      Object.entries(scion.nodes).forEach(([segment, node]) => {
        if (this.nodes[segment] === undefined) {
          this.#nodes[segment] = node;
        } else {
          this.nodes[segment].mergeNode(node);
        }
      });

      Object.entries(scion.routes).forEach(([method, route]) => {
        if (this.routes[method] === undefined) {
          this.#routes[method] = route;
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

    return this.#routes[method];
  }

  toString(replacer?: Parameters<typeof JSON.stringify>[1], space?: number): string {
    return JSON.stringify(this, replacer, space);
  }
}

export default Node;
