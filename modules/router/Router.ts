import type { Context, RouteView, Step } from '#lib/types';

import scanGlobFiles from './glob.js';
import Node from './Node.js';
import Route from './Route.js';
import validateArgument from './validateArgument.js';

// The `route` slot is defined once per context (getter-only); the WeakMap holds the latest matched
// proxy so a context can be routed again (tests do this) without redefining a non-configurable
// property.
const routeSlots = new WeakMap<object, RouteView>();

/** Constructor options for a router. */
export interface RouterOptions {
  /** Path prefix shared by every route of this router. Defaults to `''`. */
  prefix?: string;
  /** Steps applied to every request of the matching method. */
  methodSteps?: Record<string, Step[]>;
  /** Steps keyed by response status; currently stored but not invoked by `routing()`. */
  statusSteps?: Record<number, Step[]>;
}

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: factory methods (GET/POST/...) are assigned onto Router.prototype below, not by the class body
class Router {
  #prefix;

  #routeTree;

  #currentNode;

  #methodSteps: Record<string, Step[]> = {};

  #statusSteps: Record<number, Step[]> = {};

  constructor({ prefix = '', methodSteps = {}, statusSteps = {} }: RouterOptions = {}) {
    validateArgument.all({ prefix, methodSteps, statusSteps });

    this.#prefix = prefix;

    this.#routeTree = new Node('root');

    this.#currentNode = this.#routeTree;

    this.#prefix
      .split('/')
      .filter((segment) => segment)
      .forEach((segment) => {
        this.#currentNode = this.#currentNode.addNode(segment);
      });

    // Copy the step lists key by key instead of `structuredClone`: steps are functions, which
    // `structuredClone` rejects with a DataCloneError. Copying the arrays also keeps later
    // external mutations from reaching the router.
    this.#methodSteps = {};

    for (const [method, steps] of Object.entries(methodSteps)) {
      this.#methodSteps[method] = [...(steps as Step[])];
    }

    this.#statusSteps = {};

    for (const [status, steps] of Object.entries(statusSteps)) {
      this.#statusSteps[Number(status)] = [...(steps as Step[])];
    }

    this.#defineProperties();
  }

  #defineProperties() {
    const getterCache = new WeakMap();

    Object.defineProperties(this, {
      prefix: {
        enumerable: true,
        writable: false,
        value: this.#prefix,
      },
      routeTree: {
        enumerable: true,
        get() {
          return this.#routeTree;
        },
      },
      currentNode: {
        enumerable: true,
        writable: false,
        value: this.#currentNode,
      },
      methodSteps: {
        enumerable: true,
        get() {
          if (getterCache.has(this.#methodSteps)) {
            return getterCache.get(this.#methodSteps);
          }

          const result = Object.freeze(
            Object.fromEntries(
              Object.entries(this.#methodSteps).map(([key, value]) => [
                key,
                Object.freeze([...(value as Step[])]),
              ]),
            ),
          );

          getterCache.set(this.#methodSteps, result);
          return result;
        },
      },
      statusSteps: {
        enumerable: true,
        get() {
          if (getterCache.has(this.#statusSteps)) {
            return getterCache.get(this.#statusSteps);
          }

          const result = Object.freeze(
            Object.fromEntries(
              Object.entries(this.#statusSteps).map(([key, value]) => [
                key,
                Object.freeze([...(value as Step[])]),
              ]),
            ),
          );

          getterCache.set(this.#statusSteps, result);
          return result;
        },
      },
      addRoute: {
        writable: false,
        value: this.route.bind(this),
      },
    });
  }

  // `declare` keeps these out of the emitted class body: `Object.defineProperties` above creates
  // the real non-configurable readonly properties (and in its own order, which is also the
  // historical JSON/`toString()` field order).
  declare readonly prefix: string;
  declare readonly currentNode: Node;
  declare readonly routeTree: Node;
  declare readonly methodSteps: Record<string, ReadonlyArray<Step>>;
  declare readonly statusSteps: Record<number, ReadonlyArray<Step>>;

  addGlobalSteps(...steps: Step[]): Router {
    this.#routeTree.addSteps(...steps);

    return this;
  }

  addMethodSteps(method: string, ...steps: Step[]): Router {
    if (steps.length === 0) {
      console.warn('no steps to add');
      return this;
    }

    method = method.toUpperCase();

    validateArgument.all({ method, steps });

    // Replace the record rather than mutating the array in place: the `methodSteps` getter caches
    // its frozen view by record identity, so a new record is what invalidates that cache.
    this.#methodSteps = {
      ...this.#methodSteps,
      [method]: [...(this.#methodSteps[method] ?? []), ...steps],
    };

    return this;
  }

  addStatusSteps(status: number | string, ...steps: Step[]): Router {
    try {
      if (typeof status === 'string') {
        status = parseInt(status, 10);
      }
      if (typeof status !== 'number' || status < 100 || status > 599) {
        throw new Error();
      }
    } catch (_error) {
      throw new TypeError(
        'argument status must be a number or a string of number between 100 and 599',
      );
    }

    if (steps.length === 0) {
      console.warn('no steps to add');
      return this;
    }

    validateArgument.all({ status, steps });

    this.#statusSteps = {
      ...this.#statusSteps,
      [status]: [...(this.#statusSteps[status] ?? []), ...steps],
    };

    return this;
  }

  route(routePath: string, ...steps: Step[]): Route {
    validateArgument.steps(steps);

    const { method, segments } = Route.parseRoutePath(routePath);

    const reinstatePath = `${method}:/${[this.#prefix, ...segments].join('/')}`.replace(
      /\/{2,}/g,
      '/',
    );

    let { currentNode } = this;

    segments.forEach((segment) => {
      currentNode = currentNode.addNode(segment);
    });

    const route = currentNode.addRoute(method, reinstatePath, ...steps);

    return route;
  }

  batch(routes: Array<[routePath: string, ...steps: Step[]]>): Router {
    if (!Array.isArray(routes) || routes.some((route) => !Array.isArray(route))) {
      throw new TypeError('argument routes must be an array of arrays (route arguments)');
    }

    routes.forEach((route) => {
      this.route(...route);
    });

    return this;
  }

  merge(router: Router): Router {
    if (!(router instanceof Router)) {
      throw new TypeError('argument router must be an instance of Router');
    }

    if (Object.keys(router.methodSteps).length) {
      console.warn('merge will ignore argument router\'s "methodSteps"');
    }

    this.routeTree.mergeNode(router.routeTree);

    return this;
  }

  async globMerge(globPath: string): Promise<Router> {
    if (typeof globPath !== 'string' || !globPath) {
      throw new TypeError('argument globPath must be a non-empty string');
    }
    try {
      const files = await scanGlobFiles(globPath);

      // Log every file before importing it so a glob-based merge can be audited from the console.
      for (const file of files) {
        console.info(`globMerge: ${file}`);
      }

      await Promise.all(
        files.map((file) =>
          import(file)
            .then((module) => {
              const router = module?.default || module.router;

              if (router instanceof Router) {
                this.merge(router);
                return null;
              }

              console.warn(`merge ${file} error: should export a instance of Router`);
              return null;
            })
            .catch((error) => {
              console.warn(`merge ${file} error: ${error}`);
              return null;
            }),
        ),
      );

      return this;
    } catch (error) {
      console.error(`globMerge error: ${error instanceof Error ? error.message : error}`);
      throw error;
    }
  }

  // biome-ignore lint/complexity/noExcessiveLinesPerFunction: frozen debt, see docs.local size budget
  routing() {
    const router = this;
    const { routeTree } = this;

    interface StackEntry {
      index: number;
      node: Node;
      steps: ReadonlyArray<Step>;
      params: Record<string, string>;
    }

    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity lint/complexity/noExcessiveLinesPerFunction: frozen debt, see docs.local size budget
    return async function routing(this: Context) {
      try {
        const { method, path } = this.request;

        const segments = path.split('/').filter(Boolean);

        const stack: StackEntry[] = [
          {
            index: -1,
            node: routeTree,
            steps: routeTree.steps,
            params: Object.create(null) as Record<string, string>,
          },
        ];

        let matchedNode: Node | undefined;
        let matchedRoute: Route | undefined;
        let matchedSteps: Step[] | undefined;
        let matchedParams: Record<string, string> | undefined;

        while (stack.length) {
          const current = stack.pop()!;
          const { index, node, steps, params } = current;

          const newIndex = index + 1;

          if (newIndex === segments.length) {
            matchedNode = node;
            matchedRoute = node.routes[method] || node.routes.ALL;
            if (matchedRoute) {
              matchedSteps = steps.concat(router.methodSteps[method] || [], matchedRoute.steps);
              matchedParams = params;
              break;
            }
          } else {
            const wildcardNode = node.nodes['*']; // Wildcard Match
            const paramNode = node.nodes[':param']; // Parameter Match
            const segmentNode = node.nodes[segments[newIndex]]; // Exact Match

            // Priority : Exact Match > Parameter Match > Wildcard Match
            // lower priority first push to stack

            if (wildcardNode) {
              const wildcardParams = Object.assign(
                Object.create(null) as Record<string, string>,
                params,
              );
              wildcardParams['*'] = segments.slice(newIndex).join('/');
              stack.push({
                index: segments.length - 1,
                node: wildcardNode,
                steps: steps.concat(wildcardNode.steps),
                params: wildcardParams,
              });
            }
            if (paramNode) {
              const newParams = Object.assign(
                Object.create(null) as Record<string, string>,
                params,
              );
              paramNode.params.forEach((param) => {
                if (newParams[param] !== undefined) {
                  console.warn(`param ${param} already exists, will be overwritten`);
                }
                newParams[param] = segments[newIndex];
              });
              stack.push({
                index: newIndex,
                node: paramNode,
                steps: steps.concat(paramNode.steps),
                params: newParams,
              });
            }
            if (segmentNode) {
              stack.push({
                index: newIndex,
                node: segmentNode,
                steps: steps.concat(segmentNode.steps),
                params,
              });
            }
          }
        }

        if (!matchedNode) {
          this.response.status = 404;
          return this.steps.next();
        }

        if (!matchedRoute) {
          this.response.status = 405;
          return this.steps.next();
        }

        this.response.status = 200;

        // A getter-only slot: `context.route.path = ...` is already blocked by the route proxy,
        // and this also makes `context.route = ...` unreachable for later steps.
        routeSlots.set(this, matchedRoute.proxy);

        if (!Object.hasOwn(this, 'route')) {
          Object.defineProperty(this, 'route', {
            enumerable: true,
            get: () => routeSlots.get(this),
          });
        }

        this.request.params = Object.freeze(matchedParams);

        // A route may be registered without any step; `steps.after()` rejects an empty list, so
        // only splice when there is something to splice.
        if ((matchedSteps as Step[]).length) {
          this.steps.after(...(matchedSteps as Step[]));
        }

        return this.steps.next();
      } catch (error) {
        console.error(`routing error: ${error instanceof Error ? error.message : error}`);
        throw error;
      }
    };
  }

  getAllRoutes(format: 'array' | 'object' = 'array'): Route[] | Record<string, Route> {
    if (format !== 'array' && format !== 'object') {
      throw new TypeError('argument format must be "array" or "object"');
    }

    interface NodeItem {
      path: string;
      node: Node;
    }

    interface RouteItem {
      path: string;
      route: Route;
    }

    const nodes: NodeItem[] = [{ path: '', node: this.routeTree }];
    let routes: RouteItem[] = [];

    while (nodes.length) {
      const { path, node } = nodes.shift() as NodeItem;

      Object.entries(node.nodes).forEach(([segment, childNode]) => {
        nodes.push({ path: `${path}/${segment}`, node: childNode });
      });

      Object.values(node.routes).forEach((route) => {
        routes.push({ path, route });
      });
    }

    routes = routes.sort((a, b) => {
      const result = a.path.replace(':', 'Ѐ').localeCompare(b.path.replace(':', 'Ѐ'));
      return result !== 0
        ? result
        : (() => {
            const methods = ['DELETE', 'PATCH', 'PUT', 'GET', 'POST'];
            return methods.indexOf(b.route.method) - methods.indexOf(a.route.method);
          })();
    });

    return format === 'array'
      ? routes.map(({ route }) => route)
      : Object.fromEntries(routes.map(({ route }) => [route.path, route]));
  }

  toString(replacer?: Parameters<typeof JSON.stringify>[1], space?: number) {
    return JSON.stringify(this, replacer, space);
  }
}

type FactoryMethod = (path: string, ...steps: Step[]) => Route;

interface Router {
  ALL: FactoryMethod;
  all: FactoryMethod;
  GET: FactoryMethod;
  get: FactoryMethod;
  POST: FactoryMethod;
  post: FactoryMethod;
  PUT: FactoryMethod;
  put: FactoryMethod;
  PATCH: FactoryMethod;
  patch: FactoryMethod;
  DELETE: FactoryMethod;
  delete: FactoryMethod;
}

const factoryMethods = ['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

const routerPrototype = Router.prototype as unknown as Record<string, FactoryMethod>;

factoryMethods.forEach((method) => {
  routerPrototype[method] = routerPrototype[method.toLowerCase()] = function factoryMethod(
    this: Router,
    path: string,
    ...steps: Step[]
  ) {
    validateArgument.all({ path, steps });
    return this.route(`${method}:${path}`, ...steps);
  };
});

export default Router;
