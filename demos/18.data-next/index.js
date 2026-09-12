#!/usr/bin/env bun
// Public data-next walkthrough: a real SQLite model, optimistic locking, request-context command
// injection, and idempotent shutdown. It uses :memory:, so no database file remains after exit.

import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data, { DataError } from '#modules/data-next';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const data = new Data({ name: 'events', dialect: 'sqlite', file: ':memory:' });
const auditLog = data.model('auditLog', {
  fields: { action: 'string', actor: 'string', tags: ['string'] },
  indexes: [{ fields: ['actor'] }],
});

console.info('--- open a real SQLite session ---');
await data.open();

console.info('--- create and query through the public Model ---');
const created = await auditLog.create({ action: 'login', actor: 'ada', tags: ['security'] });
assert(typeof created.id === 'string' && created.id.length > 0, 'expected a generated string id');
assert(created.revision === 1, 'expected a freshly created row at revision 1');
assert(
  Number.isSafeInteger(created.createdAt) && created.updatedAt === created.createdAt,
  'expected createdAt/updatedAt to be equal integer timestamps on creation',
);
assert(
  ['id', 'revision', 'createdAt', 'updatedAt'].every((name) => Object.hasOwn(created, name)),
  'expected every framework-owned system field to be present on the created row',
);
console.info(`created ${created.id} at revision ${created.revision}`);
const many = await auditLog.findMany({ where: { actor: 'ada' }, orderBy: { createdAt: 'asc' } });
const one = await auditLog.findOne({ where: { action: 'login' } });
assert(
  many.length === 1 && one?.id === created.id,
  'expected Model queries to find the created row',
);
console.info(`findMany and findOne returned ${many.length} matching row`);

console.info('--- update with optimistic locking ---');
const updated = await auditLog.updateById(
  created.id,
  { action: 'logout' },
  { revision: created.revision },
);
assert(updated.id === created.id, 'expected updateById to keep the same primary key');
assert(updated.revision === 2, 'expected the first update to advance revision to exactly 2');
assert(
  updated.createdAt === created.createdAt && updated.updatedAt >= created.updatedAt,
  'expected createdAt to stay fixed while updatedAt never moves backward',
);
console.info(`updated to revision ${updated.revision}`);
try {
  await auditLog.updateById(created.id, { action: 'stale write' }, { revision: created.revision });
  throw new Error('expected the stale update to conflict');
} catch (error) {
  if (!(error instanceof DataError) || error.code !== 'conflict') throw error;
  console.info('stale revision was rejected with conflict');
}

console.info('--- inject the command-only Model view into a real step ---');
const context = createContext(new Request('http://localhost/'));
await runSteps(
  [
    data.context(),
    async (current) => {
      const row = await current.events.auditLog.findById(created.id);
      assert(row?.action === 'logout', 'expected context view to call Model commands');
      assert(Object.isFrozen(current.events), 'expected the context view to be frozen');
      console.info(`context.events.auditLog found ${row.id}`);
    },
  ],
  context,
);

console.info('--- delete and close idempotently ---');
assert(await auditLog.deleteById(created.id), 'expected deleteById to remove the row');
await data.close();
await data.close();
console.info('done: row deleted and SQLite session closed twice safely');
