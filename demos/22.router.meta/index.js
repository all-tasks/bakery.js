#!/usr/bin/env bun

import { Router } from '#modules';

const router = new Router();

// A node is the resource: grab it from the route tree and attach resource-level metadata.
const usersNode = router.routeTree.addNode('users');

usersNode.updateMeta({ resource: 'users' });

router.addRoute('GET:/users', async function getUsers() {
  this.response.body = 'get users';
  return this.steps.next();
});

router.addRoute('GET:/users/:id', async function getUser() {
  this.response.body = { id: this.request.params.id };
  return this.steps.next();
});

// Registering the routes above reused the same node instance.
const registered = router.routeTree.nodes.users;

console.info(JSON.stringify({ sameNode: registered === usersNode }));
console.info(JSON.stringify({ meta: registered.meta }));
console.info(JSON.stringify({ metaIsFrozen: Object.isFrozen(registered.meta) }));
console.info(JSON.stringify({ enumerableKeys: Object.keys(registered) }));
console.info(
  JSON.stringify({
    routes: Object.keys(registered.routes),
    paramRoutes: Object.keys(registered.nodes[':param'].routes),
  }),
);

// `meta` is readable from the outside, but only `updateMeta` may write it.
try {
  registered.meta = { resource: 'accounts' };
} catch (error) {
  console.info(JSON.stringify({ metaIsReadonly: error instanceof TypeError }));
}
