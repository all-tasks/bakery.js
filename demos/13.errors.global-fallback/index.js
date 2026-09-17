#!/usr/bin/env bun

import { Bakery } from '#bakery';

const port = 6013;
const host = `http://localhost:${port}`;

const bakery = new Bakery({
  port,
  onError(error, req, context) {
    console.info(
      `[onError] handling ${error.name} after it escaped the step chain` +
        ` (request ${context?.requestId ?? 'unknown'}).`,
    );

    // Anything earlier steps wrote to `context.response` is still readable here. This Response
    // is built from scratch, so the trace header has to be carried over explicitly.
    const headers = new Headers(context?.response.headers);

    return Response.json(
      {
        error: 'Service temporarily unavailable',
        path: new URL(req.url).pathname,
        requestId: context?.requestId,
      },
      { status: 503, headers },
    );
  },
});

bakery.addSteps(
  async function tagRequest(context) {
    // Written before the failure; survives into `onError` through `context`.
    context.response.headers.set('x-trace', context.requestId);

    await context.steps.next();
  },
  async function unstableDependency() {
    throw new Error('connection to inventory service failed');
  },
);

const response = await fetch(`${host}/inventory`);

console.info('Global fallback demo: onError handles errors that escaped every step.');
console.info(`/inventory -> ${response.status}`, await response.json());
console.info(`x-trace -> ${response.headers.get('x-trace')}`);
console.info(`Server is listening at ${host}; press Ctrl+C to stop it.`);
