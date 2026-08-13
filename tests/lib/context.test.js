import { describe, expect, test } from 'vitest';

import { createContext } from '#lib/context';

describe('lib - function "createContext"', () => {
  test('generates a requestId for every request', () => {
    const a = createContext(new Request('http://localhost/'));
    const b = createContext(new Request('http://localhost/'));

    expect(typeof a.requestId).toBe('string');
    expect(a.requestId.length).toBeGreaterThan(0);
    expect(a.requestId).not.toBe(b.requestId);
  });

  test('externalRequestId is undefined when no X-Request-Id header is sent', () => {
    const context = createContext(new Request('http://localhost/'));

    expect(context.externalRequestId).toBeUndefined();
  });

  test('externalRequestId preserves an incoming X-Request-Id header as-is', () => {
    const context = createContext(
      new Request('http://localhost/', {
        headers: { 'X-Request-Id': 'client-supplied-id' },
      }),
    );

    expect(context.externalRequestId).toBe('client-supplied-id');
    expect(context.requestId).not.toBe('client-supplied-id');
  });
});
