import { createProvidedState } from '#lib/provide';
import type { Step } from '#lib/types';
import validateArgument from './validateArgument.js';

class Route {
  #method: string;

  #path: string;

  #steps: Step[] = [];

  #proxy = new Proxy(this, {
    get(target, property) {
      if (typeof property !== 'string') {
        return undefined;
      }
      return property === 'proxy' || typeof target[property as keyof Route] === 'function'
        ? undefined
        : target[property as keyof Route];
    },
    set() {
      throw new Error('route is immutable');
    },
  });

  #metaState = createProvidedState<Record<string, unknown>>({}, 'meta');

  constructor(method: string, routePath: string, ...steps: Step[]) {
    validateArgument.all({ method, routePath, steps });

    this.#method = method;

    this.#path = routePath;

    this.#steps.push(...steps);

    Object.defineProperties(this, {
      method: {
        enumerable: true,
        writable: false,
        value: this.#method,
      },
      path: {
        enumerable: true,
        writable: false,
        value: this.#path,
      },
      steps: {
        enumerable: true,
        get: () => Object.freeze([...this.#steps]),
      },
      proxy: {
        enumerable: true,
        get: () => this.#proxy,
      },
      meta: {
        enumerable: true,
        get: () => this.#metaState.getView(),
      },
    });
  }

  // `declare` keeps these out of the emitted class body so the runtime properties stay exactly
  // as `Object.defineProperties` created them (non-configurable readonly), instead of being
  // pre-created as configurable fields that `delete route.meta` could remove.
  declare readonly method: string;
  declare readonly path: string;
  declare readonly steps: Step[];
  declare readonly proxy: Route;
  declare readonly meta: Readonly<Record<string, unknown>>;

  addSteps(...steps: Step[]) {
    if (steps.length === 0) {
      console.warn('no steps to add');
      return this;
    }

    validateArgument.steps(steps);

    this.#steps.push(...steps);

    return this;
  }

  updateMeta(meta: unknown) {
    if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
      throw new TypeError('meta must be an object');
    }

    this.#metaState.update(meta as Record<string, unknown>);

    return this;
  }

  toString(space?: number) {
    // Build the output object explicitly: the previous array replacer also filtered nested
    // properties, so any non-empty `meta` object was serialized as `{}`.
    return JSON.stringify({ method: this.method, path: this.path, meta: this.meta }, null, space);
  }

  static parseRoutePath(routePath: unknown) {
    try {
      if (typeof routePath !== 'string' || !routePath) {
        throw new TypeError('routePath must be a non-empty string');
      }

      const { method, path } =
        routePath.match(/^(?<method>[A-Z-]+):(?<path>\/[\w*-./:]*)$/)?.groups || {};

      if (method === undefined || path === undefined) {
        throw new TypeError('invalid routePath');
      }

      const segments = path.match(/((?<=\/):?[\w*-.]+(?![\w*-.]*[:]))+/g) || [];

      if (segments.length !== path.split('/').filter((segment) => segment).length) {
        throw new TypeError('invalid routePath');
      }

      const params = path.match(/((?<=\/:)[\w-.]+(?![\w-.]*[:]))+/g);

      return {
        method,
        path,
        segments,
        ...(params && { params }),
      };
    } catch (error) {
      console.error();
      throw error;
    }
  }

  // static matchRoutePath(routePath, method, path) {
  //   try {
  //     if (typeof routePath !== 'string' || !routePath) {
  //       throw new TypeError('routePath must be a non-empty string');
  //     }

  //     if (typeof method !== 'string' || !method) {
  //       throw new TypeError('method must be a non-empty string');
  //     }

  //     if (typeof path !== 'string' || !path) {
  //       throw new TypeError('path must be a non-empty string');
  //     }

  //     const {
  //       method: routeMethod,
  //       path: rPath,
  //       params,
  //     } = Route.parseRoutePath(routePath);

  //     if (method !== routeMethod) {
  //       return false;
  //     }

  //     // console.log(params);

  //     // if (params.length === 0) {
  //     //   return path === rPath;
  //     // }

  //     // const regex = new RegExp(`^${rPath.replace(/(:[\w-.]+)/g, '([\\w-.]+)')}$`);

  //     // console.log(regex);

  //     // return path.match(regex);
  //   } catch (error) {
  //     console.error();
  //     throw error;
  //   }
  // }
}

export default Route;
