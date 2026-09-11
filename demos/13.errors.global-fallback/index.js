#!/usr/bin/env bun

import { Bakery } from '#bakery';

const port = 6013;
const host = `http://localhost:${port}`;

const bakery = new Bakery({
  port,
  onError(error, req) {
    console.info(`[onError] handling ${error.name} after it escaped the step chain.`);

    return Response.json(
      {
        error: 'Service temporarily unavailable',
        path: new URL(req.url).pathname,
      },
      { status: 503 },
    );
  },
});

bakery.addSteps(async function unstableDependency() {
  throw new Error('connection to inventory service failed');
});

const response = await fetch(`${host}/inventory`);

console.info('Global fallback demo: onError handles errors that escaped every step.');
console.info(`/inventory -> ${response.status}`, await response.json());
console.info(`Server is listening at ${host}; press Ctrl+C to stop it.`);
