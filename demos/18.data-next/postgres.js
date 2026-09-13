#!/usr/bin/env bun
import Data from '#modules/data-next';

const url = process.env.DATA_NEXT_PG_URL ?? 'postgres://bakery:bakery@127.0.0.1:55432/bakery_test';
const data = new Data({ name: 'data-next-postgres-demo', dialect: 'postgres', url });
const events = data.model('postgresDemoEvents', { fields: { action: 'string' } });
try {
  await data.open();
  const event = await events.create({ action: 'opened' });
  console.info(`PostgreSQL event ${event.id} is at revision ${event.revision}`);
  await data.close();
} catch (error) {
  console.error(
    'PostgreSQL demo requires a reachable PostgreSQL server and the optional pg package. Start one with: docker run --rm -p 55432:5432 -e POSTGRES_USER=bakery -e POSTGRES_PASSWORD=bakery -e POSTGRES_DB=bakery_test postgres:16',
  );
  console.error(error);
  process.exitCode = 1;
}
