import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const serveMock = vi.fn(() => ({}));

vi.mock('bun', () => ({
  serve: serveMock,
}));

describe('lib - class "Bakery"', () => {
  beforeEach(() => {
    serveMock.mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('constructor calls serve once, spreading options and overriding fetch', async () => {
    const { default: Bakery } = await import('#lib/Bakery');

    const onError = () => undefined;
    new Bakery({ port: 1234, onError });

    expect(serveMock).toHaveBeenCalledTimes(1);

    const serveOptions = serveMock.mock.calls[0][0];

    expect(serveOptions.port).toBe(1234);
    expect(serveOptions.onError).toBe(onError);
    expect(typeof serveOptions.fetch).toBe('function');
  });

  test('regression: steps registered after construction are still run by the captured fetch handler', async () => {
    const { default: Bakery } = await import('#lib/Bakery');

    const bakery = new Bakery();
    const { fetch } = serveMock.mock.calls[0][0];

    // Registered AFTER construction - only observed by `fetch` if `#steps` is mutated in place
    // (push) rather than reassigned, since the array reference was captured at construction time.
    bakery.addSteps((context) => {
      context.response.body = 'late step ran';
    });

    const response = await fetch(new Request('http://localhost/'));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('late step ran');
  });

  test('addSteps throws TypeError for non-function arguments', async () => {
    const { default: Bakery } = await import('#lib/Bakery');

    const bakery = new Bakery();

    expect(() => bakery.addSteps(42)).toThrow(TypeError);
    expect(() => bakery.addSteps(() => {}, 'nope')).toThrow(TypeError);
  });

  test('addSteps with no arguments warns and does not throw', async () => {
    const { default: Bakery } = await import('#lib/Bakery');

    const bakery = new Bakery();

    expect(() => bakery.addSteps()).not.toThrow();
    expect(console.warn).toHaveBeenCalledWith('no steps to add');
  });

  test('addSteps returns this, and "add" is a working bound alias', async () => {
    const { default: Bakery } = await import('#lib/Bakery');

    const bakery = new Bakery();
    const step = () => {};

    expect(bakery.addSteps(step)).toBe(bakery);

    const { add } = bakery;
    expect(() => add(step)).not.toThrow();

    const { fetch } = serveMock.mock.calls[0][0];
    const response = await fetch(new Request('http://localhost/'));
    expect(response.status).toBe(400);
  });

  test('fetch handler returns a bare 500 when a step throws', async () => {
    const { default: Bakery } = await import('#lib/Bakery');

    const bakery = new Bakery();
    bakery.addSteps(() => {
      throw new Error('boom');
    });

    const { fetch } = serveMock.mock.calls[0][0];
    const response = await fetch(new Request('http://localhost/'));

    expect(response.status).toBe(500);
  });

  test('fetch handler delegates to onError, using its returned Response', async () => {
    const { default: Bakery } = await import('#lib/Bakery');

    const onError = vi.fn(() => new Response('teapot', { status: 418 }));
    const bakery = new Bakery({ onError });
    bakery.addSteps(() => {
      throw new Error('boom');
    });

    const { fetch } = serveMock.mock.calls[0][0];
    const response = await fetch(new Request('http://localhost/'));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(418);
    expect(await response.text()).toBe('teapot');
  });

  test('fetch handler falls back to bare 500 when onError returns undefined', async () => {
    const { default: Bakery } = await import('#lib/Bakery');

    const bakery = new Bakery({ onError: () => undefined });
    bakery.addSteps(() => {
      throw new Error('boom');
    });

    const { fetch } = serveMock.mock.calls[0][0];
    const response = await fetch(new Request('http://localhost/'));

    expect(response.status).toBe(500);
  });
});
