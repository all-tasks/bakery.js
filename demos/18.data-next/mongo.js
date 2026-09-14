#!/usr/bin/env bun
import Data from '#modules/data-next';

const url = process.env.DATA_NEXT_MONGO_URL ?? 'mongodb://127.0.0.1:27017';
const data = new Data({
  name: 'data-next-mongo-demo',
  dialect: 'mongo',
  url,
  database: 'bakery_demo',
});
const events = data.model('mongoDemoEvents', { fields: { action: 'string' } });
try {
  await data.open();
  const event = await events.create({ action: 'opened' });
  console.info(`MongoDB event ${event.id} is at revision ${event.revision}`);
  await data.close();
} catch (error) {
  console.error(
    'MongoDB demo requires a reachable MongoDB server and the optional mongodb package. Start one with: docker run --rm -p 27017:27017 mongo:7',
  );
  console.error(error);
  process.exitCode = 1;
}
