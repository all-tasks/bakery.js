import Bakery from '../../index.js';

const app = new Bakery({ hostname: '127.0.0.1', port: 0 });
try {
  app.addSteps((context) => {
    context.response.body = 'Hello from Bakery';
  });
  const response = await fetch(app.server.url);
  const body = await response.text();
  if (response.status !== 200 || body !== 'Hello from Bakery') {
    throw new Error(`Unexpected response: ${response.status} ${body}`);
  }
  console.log(`${app.server.url} -> ${body}`);
} finally {
  await app.server.stop(true);
}
