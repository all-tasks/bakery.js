#!/usr/bin/env bun
// modules/data-next INC-5 walkthrough: construct (zero I/O) -> reject use before open() -> open a
// real sqlite session -> declare a model (synchronous, no I/O, not yet a usable public Model) ->
// managed native SQL for real: run() builds a table, query() reads rows back, transaction() commits
// and rolls back a real transaction -> the raw escape hatch (read-only usage) -> manual close()
// (idempotent). Uses `:memory:`, so the process leaves no files behind.
//
// Host-driven shutdown (a Bakery instance awaiting Data#close() as part of its own shutdown
// sequence) is not implemented yet - see this module's README, "Not implemented yet" - so this
// demo only exercises manual close(), called twice to show it is idempotent.

import Data, { DataError } from '#modules/data-next';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const data = new Data({ name: 'demo', dialect: 'sqlite', file: ':memory:' });
console.info(`constructed: state="${data.state}" (no connection opened yet)`);

console.info('--- calling native before open() is rejected ---');
let nativeBeforeOpenThrew = false;
try {
  data.native;
} catch (error) {
  nativeBeforeOpenThrew = true;
  if (!(error instanceof DataError) || error.code !== 'not_connected') throw error;
  console.info(`rejected as expected: ${error instanceof DataError} (${error.code})`);
}
assert(nativeBeforeOpenThrew, 'expected native access before open() to throw');

console.info('--- model() is synchronous and works before open() ---');
data.model('post', {
  fields: {
    title: 'string',
    published: 'boolean',
  },
});
console.info('declared model "post" (no driver touched; no public Model yet - see README)');

console.info('--- open() ---');
await data.open();
console.info(`open: state="${data.state}"`);
console.info(`raw is available: ${data.raw !== undefined}`);

console.info('--- managed native run(): build a table ---');
await data.native.run('CREATE TABLE post (id TEXT PRIMARY KEY, title TEXT, published INTEGER)');
console.info('created table "post" via native.run()');

console.info('--- managed native run(): insert a row with bound parameters ---');
await data.native.run('INSERT INTO post (id, title, published) VALUES (?, ?, ?)', [
  'p1',
  'Hello, native SQL',
  1,
]);
console.info('inserted one row via native.run()');

console.info('--- managed native query(): read rows back (driver shape, not model-decoded) ---');
const rows = await data.native.query('SELECT * FROM post ORDER BY id');
assert(rows.length === 1, 'expected one row after the first insert');
console.info(`read back ${rows.length} row(s): ${JSON.stringify(rows[0])}`);
console.info('note: "published" is the raw driver value 1, not a decoded boolean - see README');

console.info('--- managed native transaction(): commits when the callback resolves ---');
await data.native.transaction(async (tx) => {
  await tx.run('INSERT INTO post (id, title, published) VALUES (?, ?, ?)', [
    'p2',
    'Committed row',
    0,
  ]);
});
const rowsAfterCommit = await data.native.query('SELECT * FROM post');
assert(rowsAfterCommit.length === 2, 'expected two rows after commit');
console.info(`row count after commit: ${rowsAfterCommit.length}`);

console.info('--- managed native transaction(): rolls back when the callback throws ---');
const rollbackSentinel = new Error('deliberate failure to demonstrate rollback');
let rollbackThrew = false;
try {
  await data.native.transaction(async (tx) => {
    await tx.run('INSERT INTO post (id, title, published) VALUES (?, ?, ?)', [
      'p3',
      'Rolled back row',
      0,
    ]);
    throw rollbackSentinel;
  });
} catch (error) {
  rollbackThrew = true;
  if (error !== rollbackSentinel) throw error;
  console.info(
    `transaction rejected as expected, error passed through unchanged: ${error.message}`,
  );
}
assert(rollbackThrew, 'expected rollback demonstration transaction to reject');
const rowsAfterRollback = await data.native.query('SELECT * FROM post');
assert(rowsAfterRollback.length === 2, 'expected rollback to preserve two rows');
console.info(`row count after rollback (unchanged): ${rowsAfterRollback.length}`);

console.info('--- declaring the same model twice throws synchronously ---');
let duplicateModelThrew = false;
try {
  data.model('post', { fields: { title: 'string' } });
} catch (error) {
  duplicateModelThrew = true;
  if (!(error instanceof TypeError)) throw error;
  console.info(`rejected as expected: ${error instanceof TypeError}`);
}
assert(duplicateModelThrew, 'expected duplicate model declaration to throw');

console.info('--- data.raw: the final read-only escape hatch (bun:sqlite Database) ---');
const rawCount = data.raw.query('SELECT COUNT(*) AS count FROM post').get();
assert(rawCount.count === 2, 'expected raw query to see two rows');
console.info(`raw.query() sees the same rows native SQL wrote: count=${rawCount.count}`);

console.info('--- manual close() (idempotent) ---');
await data.close();
console.info(`closed: state="${data.state}"`);
await data.close();
console.info('second close() was a no-op, as expected');

console.info('note: host-shutdown integration is not implemented yet.');
console.info('note: a public Model object and observer/metadata events are not implemented yet.');
console.info('done (sqlite :memory: database closed, no files left behind).');
