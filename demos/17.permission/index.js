#!/usr/bin/env bun
// Permission Phase 3a walkthrough. It drives a real Router through the framework's own step engine
// instead of hand-assigning `context.route`: `router.routing()` matches the request path, publishes
// the matched route on the context, and splices in the steps collected along the match - including
// the `permission.check()` step registered as a global step. Every handler therefore runs on the
// same route-injected pipeline a real Bakery request would.
//
// It uses runSteps/createContext rather than a live server so the process exits on its own.

import { createContext } from '#lib/context';
import { HttpError } from '#lib/errors';
import { runSteps } from '#lib/steps';
import Data from '#modules/data';
import { Permission } from '#modules/permission';
import { Router } from '#modules/router';

const data = new Data({ name: 'permission-demo', dialect: 'sqlite', file: ':memory:' });
await data.open();
const permission = new Permission({ data });

await permission.createNode({ name: 'public', apis: ['GET:/health'] });
const reports = await permission.createNode({ name: 'reports', apis: ['GET:/reports'] });
const member = await permission.createRole({ name: 'report-reader', grants: [reports.id] });
await permission.upsertUser('demo-user', { roles: [member.id] });
await permission.seed();

const router = new Router();
// The authorization step is a *global* step: routing collects it along the match and splices it in
// after itself, so it always sees `context.route` and always runs before the route's own handler.
// (`check()`'s default reader takes the payload from `context.session.permission`.)
router.addGlobalSteps(permission.check());
// `router.route('GET:/x')` is the same registration path as `router.get('/x')`, minus the
// convenience factory's `validateArgument.all({ path, steps })` call - whose `path` validator is
// commented out in modules/router/validateArgument.ts, so the factory logs one
// "path validator not found" warning per route (a frozen-area defect, not a permission one).
router.route('GET:/health', (context) => {
  const { userId } = context.permission.payload;
  console.info(`/health: allowed as ${userId || 'anonymous'}`);
});
router.route('GET:/reports', (context) => {
  console.info(`/reports: allowed as ${context.permission.payload.userId}`);
});
router.route('GET:/forbidden', () => {
  console.info('/forbidden: allowed');
});

permission.refreshCatalog(router);
const payload = await permission.resolvePermissions('demo-user');

async function request(path, sessionPayload) {
  const context = createContext(new Request(`http://demo.test${path}`));
  if (sessionPayload) context.session = { permission: sessionPayload };
  try {
    await runSteps([router.routing()], context);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 'unexpected error';
    console.info(`${path}: denied with ${status}`);
  }
}

await request('/health'); // public node, no session - anonymous immutable payload
await request('/reports', payload); // granted through the report-reader role
await request('/forbidden', payload); // catalogued, but the payload does not grant it

await data.close();
