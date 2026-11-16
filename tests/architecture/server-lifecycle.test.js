import { describe, expect, test } from 'bun:test';

import Bakery from '../../index.js';

describe('architecture - server lifecycle', () => {
  test('starts on an assigned local port, serves late steps, and stops accepting requests', async () => {
    const app = new Bakery({ hostname: '127.0.0.1', port: 0 });
    try {
      app.addSteps((context) => {
        context.response.body = 'server lifecycle';
      });
      expect(app.server.port).toBeGreaterThan(0);
      expect(app.server.url.hostname).toBe('127.0.0.1');
      expect(Number(app.server.url.port)).toBe(app.server.port);
      const response = await fetch(app.server.url);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('server lifecycle');

      await app.server.stop(true);
      await expect(fetch(app.server.url, { keepalive: false })).rejects.toThrow();
      // Bun 1.3.6 permits another awaited stop on the same server.
      await expect(app.server.stop(true)).resolves.toBeUndefined();
    } finally {
      await app.server?.stop(true);
    }
  });

  test('propagates startup errors when the local port is already in use', async () => {
    const app = new Bakery({ hostname: '127.0.0.1', port: 0 });
    let unexpected;
    try {
      expect(() => {
        unexpected = new Bakery({ hostname: '127.0.0.1', port: app.server.port });
      }).toThrow();
    } finally {
      await unexpected?.server.stop(true);
      await app.server.stop(true);
    }
  });
});
