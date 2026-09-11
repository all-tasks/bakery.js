#!/usr/bin/env bun

import { Bakery, errorBoundary, HttpError, jsonErrorHandler } from '#bakery';

const port = 6011;
const host = `http://localhost:${port}`;

const bakery = new Bakery({ port });

bakery.addSteps(errorBoundary(jsonErrorHandler), async function validateRequest() {
  if (this.request.path === '/invalid-email') {
    throw new HttpError(422, 'email is required', {
      details: { field: 'email' },
    });
  }

  throw new HttpError(500, 'database password must stay private', {
    details: { connection: 'postgres://secret@db' },
  });
});

async function showResponse(path) {
  const response = await fetch(`${host}${path}`);
  console.info(`${path} -> ${response.status}`, await response.json());
}

console.info('JSON error-boundary demo: an error boundary protects later steps.');
await showResponse('/invalid-email');
await showResponse('/database-failure');
console.info(`Server is listening at ${host}; press Ctrl+C to stop it.`);
