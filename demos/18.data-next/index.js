#!/usr/bin/env bun
// modules/data-next INC-2 walkthrough: construct (zero I/O) -> reject use before open() -> open a
// real sqlite session -> declare a model (synchronous, no I/O) -> managed-native operations are
// honestly unsupported this increment -> closeWith registration -> manual close() (idempotent,
// unregisters the closeWith listener). Uses `:memory:`, so the process leaves no files behind.
//
// Does not start a real Bakery/Bun.serve() server (lib/Bakery.ts exposes no stop()); a plain
// EventTarget stands in for the `closeWith` host here since all this demo needs is something that
// can dispatch a 'close' event - see internal/lifecycle.ts's header for why that duck type is
// enough to work with a real Bakery instance too.

import Data, { DataError } from '#modules/data-next';

const data = new Data({ name: 'demo', dialect: 'sqlite', file: ':memory:' });
console.info(`constructed: state="${data.state}" (no connection opened yet)`);

console.info('--- calling native before open() is rejected ---');
try {
  data.native;
} catch (error) {
  console.info(`rejected as expected: ${error instanceof DataError} (${error.code})`);
}

console.info('--- model() is synchronous and works before open() ---');
data.model('post', {
  fields: {
    title: 'string',
    published: 'boolean',
  },
});
console.info('declared model "post" (no driver touched)');

console.info('--- open() ---');
const bakery = new EventTarget();
await data.open({ closeWith: bakery });
console.info(`open: state="${data.state}"`);
console.info(`raw is available: ${data.raw !== undefined}`);

console.info('--- declaring the same model twice throws synchronously ---');
try {
  data.model('post', { fields: { title: 'string' } });
} catch (error) {
  console.info(`rejected as expected: ${error instanceof TypeError}`);
}

console.info('--- managed native operations are stubs this increment, not silently missing ---');
try {
  await data.native.query('SELECT 1');
} catch (error) {
  console.info(`honestly unsupported: ${error instanceof DataError} (${error.code})`);
}

console.info('--- manual close() (idempotent, unregisters the closeWith listener) ---');
await data.close();
console.info(`closed: state="${data.state}"`);
await data.close();
console.info('second close() was a no-op, as expected');

console.info('--- a closeWith host firing "close" after manual close() is a no-op ---');
bakery.dispatchEvent(new Event('close'));
console.info(`state after host close event: "${data.state}"`);

console.info('done (sqlite :memory: database closed, no files left behind).');
