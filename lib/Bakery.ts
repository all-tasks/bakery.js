#!/usr/bin/env bun

import type { Serve } from 'bun';
import { serve } from 'bun';

import { createFetchHandler } from './fetchHandler.js';

import type { BakeryOptions, Step } from './types.js';

class Bakery extends EventTarget {
  #steps: Step[] = [];

  constructor(options: BakeryOptions = {}) {
    super();

    serve({
      ...options,
      fetch: createFetchHandler(this.#steps, options),
    } as Serve.Options<undefined, never>);

    this.add = this.addSteps.bind(this);
  }

  addSteps(...steps: Step[]) {
    if (!Array.isArray(steps) || steps.some((step) => typeof step !== 'function')) {
      throw new TypeError('steps must be an array of functions');
    }

    if (steps.length === 0) {
      console.warn('no steps to add');
      return this;
    }

    this.#steps.push(...steps);

    return this;
  }

  add: typeof this.addSteps;
}

export default Bakery;
