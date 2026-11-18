#!/usr/bin/env bun

import assert from 'node:assert/strict';

import Bakery from '#bakery';
import { Router } from '#modules';

const port = 6010;
const host = `http://localhost:${port}`;

const bakery = new Bakery({ port });
const router = new Router({ prefix: '/api' });

router.addGlobalSteps(async function logger() {
  console.info(`-> ${this.request.method} ${this.request.path}`);
  await this.steps.next();
  console.info(`<- ${this.response.status} ${this.request.method} ${this.request.path}`);
});

router.addMethodSteps('GET', async function markGet() {
  this.response.headers.set('x-get-method-step', '1');
  await this.steps.next();
});

// `batch` registers multiple routes in one call.
router.batch([
  [
    'GET:/ping',
    async function ping() {
      this.response.body = 'pong';
      return this.steps.next();
    },
  ],
  [
    'POST:/orders/:id',
    async function updateOrder() {
      this.response.body = `order ${this.request.params.id}`;
      return this.steps.next();
    },
  ],
]);

// Path priority: exact > :param > wildcard, independent of registration order.
router.addRoute('GET:/users/current', async function currentUser() {
  this.response.body = 'current user';
  return this.steps.next();
});

router.addRoute('GET:/users/:id', async function getUser() {
  this.response.body = `user ${this.request.params.id}`;
  return this.steps.next();
});

router.addRoute('GET:/users/*', async function usersRest() {
  this.response.body = `users rest: ${this.request.params['*']}`;
  return this.steps.next();
});

// `ALL` answers every method; a specific method would win over it.
router.addRoute('ALL:/echo', async function echo() {
  this.response.body = `${this.request.method} ${this.request.path}`;
  return this.steps.next();
});

// `Route.meta` is the operation-level extension point.
const metaRoute = router.addRoute('GET:/meta', async function metaRoute() {
  this.response.body = 'meta route';
  return this.steps.next();
});
metaRoute.updateMeta({ title: 'meta route' });

// Merge another router that shares the same prefix.
const teams = new Router({ prefix: '/api' });
teams.addRoute('GET:/teams', async function getTeams() {
  this.response.body = 'teams';
  return this.steps.next();
});
router.merge(teams);

// Load a route module from disk with Bun's native glob (`Bun.Glob`).
await router.globMerge(`${import.meta.dir}/partners*.js`);

bakery.addSteps(router.routing());

async function call(method, path, expectedStatus, expectedBody) {
  const response = await fetch(`${host}${path}`, { method });
  const text = await response.text();

  console.info(
    `${method.padEnd(5)} ${path.padEnd(20)} -> ${response.status} ${JSON.stringify(text)}`,
  );
  assert.equal(response.status, expectedStatus, `${method} ${path} status`);
  if (expectedBody !== undefined) {
    assert.equal(text, expectedBody, `${method} ${path} body`);
  }

  return response;
}

try {
  const current = await call('GET', '/api/users/current', 200, 'current user');
  assert.equal(current.headers.get('x-get-method-step'), '1');

  await call('GET', '/api/users/42', 200, 'user 42'); // param
  await call('GET', '/api/users/a/b', 200, 'users rest: a/b'); // wildcard capture
  await call('GET', '/api/ping', 200, 'pong'); // batch
  await call('POST', '/api/orders/7', 200, 'order 7');
  await call('GET', '/api/orders/7', 405); // node exists, method does not
  await call('GET', '/api/missing', 404); // no node
  await call('PATCH', '/api/echo', 200, 'PATCH /api/echo'); // ALL
  await call('GET', '/api/teams', 200, 'teams'); // merge
  await call('GET', '/api/partners', 200, 'partners'); // globMerge
  await call('GET', '/api/meta', 200, 'meta route'); // Route.meta

  const routes = router.getAllRoutes('object');

  console.info(JSON.stringify({ routeCount: Object.keys(routes).length }));
  console.info(JSON.stringify({ routeMeta: routes['GET:/api/meta'].meta }));
} finally {
  bakery.server.stop();
}
