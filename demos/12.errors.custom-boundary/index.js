#!/usr/bin/env bun

import { Bakery, errorBoundary, HttpError } from '#bakery';

const port = 6012;
const host = `http://localhost:${port}`;

const bakery = new Bakery({ port });

bakery.addSteps(
  errorBoundary((error, context) => {
    console.info(`[errorBoundary] translating ${error.name} into the application response.`);

    if (error instanceof HttpError) {
      context.response.status = error.status;
      context.response.body = {
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
        requestId: context.requestId,
      };
      return;
    }

    context.response.status = 500;
    context.response.body = { code: 'INTERNAL_ERROR' };
  }),
  async function loadOrder() {
    throw new HttpError(404, 'order 42 does not exist');
  },
);

const response = await fetch(`${host}/orders/42`);

console.info('Custom error-boundary demo: the app owns the response schema.');
console.info(`/orders/42 -> ${response.status}`, await response.json());
console.info(`Server is listening at ${host}; press Ctrl+C to stop it.`);
