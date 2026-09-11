#!/usr/bin/env bun
// modules/data Phase 1 walkthrough: register a sqlite database, declare a document-shaped model,
// exercise channel 1 (uniform CRUD + where DSL + optimistic locking), channel 2 (raw SQL +
// transaction), and the request-time context.data injection. Uses `:memory:` throughout, so the
// process leaves no files behind.
//
// Does not start a real Bakery/Bun.serve() server: Bakery never exposes the underlying server's
// stop() (see lib/Bakery.ts), so a live server would leave this process listening forever instead
// of exiting on its own. `runSteps` + `createContext` (the same primitives Bakery itself calls per
// request) exercise data.context() exactly the same way, without that side effect - see
// docs.local/V0907-data-phase1-implementation-recap.md's decision log.

import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data, { DataError } from '#modules/data';

const data = new Data();

// 1. register + connect (sqlite is the zero-dependency default; :memory: leaves no trace on disk)
data.register({ dialect: 'sqlite', file: ':memory:' });
await data.connect();

// 2. scope + model
const blog = data.scope('blog', { database: 'main' });
const posts = blog.model('post', {
  fields: {
    title: 'string',
    body: 'string',
    published: 'boolean',
    tags: ['string'],
    meta: 'json',
  },
  indexes: [{ fields: ['title'], unique: true }],
});

console.info('--- channel 1: uniform CRUD ---');

const first = await posts.create({
  title: 'Hello bakery.js',
  body: 'A tiny document-shaped model.',
  published: true,
  tags: ['intro', 'bakery'],
  meta: { readingMinutes: 2 },
});
console.info(`created "${first.title}" (id=${first.id}, revision=${first.revision})`);

await posts.create({
  title: 'Draft: work in progress',
  body: 'Not published yet.',
  published: false,
  tags: ['draft'],
  meta: {},
});

console.info('--- where DSL ---');
const published = await posts.findMany({ where: { published: true } });
console.info(`published posts: ${published.map((post) => post.title).join(', ')}`);

const tagged = await posts.findMany({ where: { tags: { has: 'intro' } } });
console.info(`tagged "intro": ${tagged.map((post) => post.title).join(', ')}`);

const prefixed = await posts.findMany({ where: { title: { startsWith: 'Hello' } } });
console.info(`title starts with "Hello": ${prefixed.map((post) => post.title).join(', ')}`);

console.info('--- optimistic locking ---');
const { affected, row: updated } = await posts.updateById(
  first.id,
  { published: false },
  {
    revision: first.revision,
  },
);
console.info(`updateById succeeded: affected=${affected}, new revision=${updated.revision}`);

try {
  // `first.revision` is now stale (the row moved to revision 2 above) - this must be rejected.
  await posts.updateById(first.id, { published: true }, { revision: first.revision });
} catch (error) {
  console.info(`stale revision correctly rejected: ${error instanceof DataError} (${error.code})`);
}

console.info('--- channel 2: raw SQL + transaction ---');
const db = data.db('main');
const [{ total }] = await db.raw.sql('SELECT COUNT(*) AS total FROM blog_post');
console.info(`raw.sql count: ${total}`);

await db.transaction(async (tx) => {
  await tx.run('UPDATE blog_post SET body = ? WHERE title = ?', [
    'Updated via a channel-2 transaction.',
    'Draft: work in progress',
  ]);
});
const draft = await posts.findOne({ where: { title: 'Draft: work in progress' } });
console.info(`transaction committed: body="${draft.body}"`);

console.info('--- request-time injection: context.data ---');
const step = data.context();
let seenModels;
await runSteps(
  [
    step,
    function readHandler(context) {
      seenModels = context.data;
      return context.steps.next();
    },
  ],
  createContext(new Request('http://local.test/posts')),
);
console.info(`context.data keys: ${Object.keys(seenModels).join(', ')}`);
console.info(`context.data.post is read-only: create is ${typeof seenModels.post.create}`);
const viaContext = await seenModels.post.findMany({ where: { published: true } });
console.info(`read through context.data: ${viaContext.length} published post(s)`);

await data.close();
console.info('done (sqlite :memory: database closed, no files left behind).');
