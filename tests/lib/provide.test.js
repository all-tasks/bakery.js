import { describe, expect, test } from 'vitest';

import { createContext } from '#lib/context';
import provide, { createProvidedState } from '#lib/provide';
import runSteps from '#lib/steps';

describe('lib - function "createProvidedState"', () => {
  test('view caching: reads with no write return the same object reference', () => {
    const { getView } = createProvidedState({ id: 1 });

    const first = getView();
    const second = getView();

    expect(first).toBe(second);
  });

  test('update shallow-merges and invalidates the cached view', () => {
    const { getView, update } = createProvidedState({ id: 1, name: 'a' });

    const before = getView();
    update({ name: 'b' });
    const after = getView();

    expect(after).not.toBe(before);
    expect(after).toEqual({ id: 1, name: 'b' });
  });

  test('replace swaps the state entirely', () => {
    const { getView, replace } = createProvidedState({ id: 1, name: 'a' });

    replace({ id: 2 });

    expect(getView()).toEqual({ id: 2 });
  });

  test('update/replace reject non plain objects with TypeError', () => {
    const { update, replace } = createProvidedState({ id: 1 });

    expect(() => update(null)).toThrow(TypeError);
    expect(() => update([])).toThrow(TypeError);
    expect(() => update('a')).toThrow(TypeError);
    expect(() => replace(null)).toThrow(TypeError);
    expect(() => replace([])).toThrow(TypeError);
    expect(() => replace(1)).toThrow(TypeError);
  });

  test('seal disables update/replace with Error, is idempotent, and reads still work', () => {
    const { getView, update, replace, seal } = createProvidedState({ id: 1 });

    seal();

    expect(() => update({ id: 2 })).toThrow(Error);
    expect(() => replace({ id: 2 })).toThrow(Error);
    expect(() => seal()).not.toThrow();
    expect(getView()).toEqual({ id: 1 });
  });

  test('bad argument is checked before the sealed check', () => {
    const { update, seal } = createProvidedState({ id: 1 });

    seal();

    expect(() => update(null)).toThrow(TypeError);
  });

  test('shallow boundary: nested objects inside the state remain mutable', () => {
    const { getView } = createProvidedState({ nested: { count: 0 } });

    const view = getView();
    view.nested.count = 42;

    expect(view.nested.count).toBe(42);
  });

  test('update/replace reject non-plain objects (Date, Map, class instances) with TypeError', () => {
    class Foo {
      constructor() {
        this.a = 1;
      }
    }

    const { update, replace } = createProvidedState({ id: 1 });

    expect(() => update(new Date())).toThrow(TypeError);
    expect(() => update(new Map())).toThrow(TypeError);
    expect(() => update(new Foo())).toThrow(TypeError);
    expect(() => replace(new Date())).toThrow(TypeError);
    expect(() => replace(new Map())).toThrow(TypeError);
    expect(() => replace(new Foo())).toThrow(TypeError);
  });

  test('sealed error messages include the label when provided, and fall back without one', () => {
    const labeled = createProvidedState({ id: 1 }, 'user');
    const unlabeled = createProvidedState({ id: 1 });

    labeled.seal();
    unlabeled.seal();

    expect(() => labeled.update({ id: 2 })).toThrow(
      'namespace "user" is sealed and can no longer be updated',
    );
    expect(() => labeled.replace({ id: 2 })).toThrow(
      'namespace "user" is sealed and can no longer be replaced',
    );
    expect(() => unlabeled.update({ id: 2 })).toThrow(
      'namespace is sealed and can no longer be updated',
    );
    expect(() => unlabeled.replace({ id: 2 })).toThrow(
      'namespace is sealed and can no longer be replaced',
    );
  });

  test('reentrant update via a patch getter throws instead of silently losing the inner write', () => {
    const s = createProvidedState({ a: 1 });

    expect(() =>
      s.update({
        get b() {
          s.update({ inner: 'SET' });
          return 2;
        },
      }),
    ).toThrow(Error);

    expect(s.getView()).toEqual({ a: 1 });
  });

  test('reentrant replace via a patch getter throws instead of silently losing the inner write', () => {
    const s = createProvidedState({ a: 1 });

    expect(() =>
      s.replace({
        get b() {
          s.update({ inner: 'SET' });
          return 2;
        },
      }),
    ).toThrow(Error);

    expect(s.getView()).toEqual({ a: 1 });
  });

  test('a bad argument in a nested reentrant call throws its own TypeError, not the reentrancy error', () => {
    const s = createProvidedState({ a: 1 });

    expect(() =>
      s.update({
        get b() {
          s.update(null);
          return 2;
        },
      }),
    ).toThrow(TypeError);

    expect(s.getView()).toEqual({ a: 1 });

    // guard is not left stuck: a normal update afterward still works
    s.update({ a: 2 });
    expect(s.getView()).toEqual({ a: 2 });
  });

  test('reentrant replace via a replacement getter throws instead of silently losing the inner write', () => {
    const s = createProvidedState({ a: 1 });

    expect(() =>
      s.replace({
        get b() {
          s.replace({ inner: 'SET' });
          return 2;
        },
      }),
    ).toThrow('cannot update namespace while an update for the same namespace is in progress');

    expect(s.getView()).toEqual({ a: 1 });
  });
});

describe('lib - function "provide"', () => {
  test('mounts a readable, enumerable namespace on context', () => {
    const context = {};

    provide(context, 'user', { id: 1 });

    expect(context.user).toEqual({ id: 1 });
    expect(Object.keys(context)).toContain('user');
  });

  test('assignment to the namespace throws TypeError (getter-only, strict mode)', () => {
    const context = {};

    provide(context, 'user', { id: 1 });

    expect(() => {
      context.user = { id: 2 };
    }).toThrow(TypeError);
  });

  test('the view is frozen: top-level mutation throws in strict mode', () => {
    const context = {};

    provide(context, 'user', { name: 'a' });

    expect(Object.isFrozen(context.user)).toBe(true);
    expect(() => {
      context.user.name = 'x';
    }).toThrow(TypeError);
  });

  test('nested object inside the provided value is still mutable (shallow freeze only)', () => {
    const context = {};

    provide(context, 'user', { profile: { name: 'a' } });

    context.user.profile.name = 'b';

    expect(context.user.profile.name).toBe('b');
  });

  test('handle.update is reflected by the getter, with a new object identity', () => {
    const context = {};

    const handle = provide(context, 'user', { id: 1, name: 'a' });
    const before = context.user;

    handle.update({ name: 'b' });

    expect(context.user).not.toBe(before);
    expect(context.user).toEqual({ id: 1, name: 'b' });
  });

  test('handle.replace swaps state entirely, old keys gone', () => {
    const context = {};

    const handle = provide(context, 'user', { id: 1, name: 'a' });

    handle.replace({ id: 2 });

    expect(context.user).toEqual({ id: 2 });
  });

  test('handle.seal blocks further writes, is idempotent, reads still work', () => {
    const context = {};

    const handle = provide(context, 'user', { id: 1 });

    handle.seal();

    expect(() => handle.update({ id: 2 })).toThrow(Error);
    expect(() => handle.replace({ id: 2 })).toThrow(Error);
    expect(() => handle.seal()).not.toThrow();
    expect(context.user).toEqual({ id: 1 });
  });

  test('redefinition and deletion are blocked (configurable: false), original value survives', () => {
    const context = {};

    provide(context, 'user', { id: 1 });

    expect(() => {
      Object.defineProperty(context, 'user', { value: { id: 2 } });
    }).toThrow(TypeError);
    expect(() => {
      delete context.user;
    }).toThrow(TypeError);
    expect(context.user).toEqual({ id: 1 });
  });

  test('handle is not reachable from context', () => {
    const context = {};

    provide(context, 'user', { id: 1 });

    expect(context.user.update).toBeUndefined();
    expect(context.user.replace).toBeUndefined();
    expect(context.user.seal).toBeUndefined();
    expect(context.getHandle).toBeUndefined();
  });

  test('validate name argument', () => {
    const context = {};

    expect(() => provide(context, '', { id: 1 })).toThrow(TypeError);
    expect(() => provide(context, true, { id: 1 })).toThrow(TypeError);
    expect(() => provide(context, undefined, { id: 1 })).toThrow(TypeError);
  });

  test('reserved names are rejected with TypeError', () => {
    const reserved = ['req', 'request', 'response', 'steps', 'route', 'throw', 'next', 'provide'];

    reserved.forEach((name) => {
      const context = {};
      expect(() => provide(context, name, { id: 1 })).toThrow(TypeError);
    });
  });

  test('names that collide with Object.prototype members are rejected with TypeError', () => {
    const objectPrototypeNames = [
      'toString',
      'constructor',
      'hasOwnProperty',
      'valueOf',
      '__proto__',
    ];

    objectPrototypeNames.forEach((name) => {
      const context = {};
      expect(() => provide(context, name, { id: 1 })).toThrow(TypeError);
    });
  });

  test('duplicate provide of the same name throws Error', () => {
    const context = {};

    provide(context, 'user', { id: 1 });

    expect(() => provide(context, 'user', { id: 2 })).toThrow(Error);
  });

  test('validate initial argument', () => {
    const context = {};

    expect(() => provide(context, 'user', null)).toThrow(TypeError);
    expect(() => provide(context, 'user', [])).toThrow(TypeError);
    expect(() => provide(context, 'user', 'a')).toThrow(TypeError);
    expect(() => provide(context, 'user', 1)).toThrow(TypeError);
  });

  test('initial rejects non-plain objects (Date, Map, class instances) with TypeError', () => {
    class Foo {
      constructor() {
        this.a = 1;
      }
    }

    expect(() => provide({}, 'user', new Date())).toThrow(TypeError);
    expect(() => provide({}, 'user', new Map())).toThrow(TypeError);
    expect(() => provide({}, 'user', new Foo())).toThrow(TypeError);
  });

  test('sealed error message from a provide()-mounted namespace includes its name', () => {
    const context = {};

    const handle = provide(context, 'user', { id: 1 });
    handle.seal();

    expect(() => handle.update({ id: 2 })).toThrow(
      'namespace "user" is sealed and can no longer be updated',
    );
    expect(() => handle.replace({ id: 2 })).toThrow(
      'namespace "user" is sealed and can no longer be replaced',
    );
  });

  test('the returned handle is frozen', () => {
    const context = {};

    const handle = provide(context, 'user', { id: 1 });

    expect(Object.isFrozen(handle)).toBe(true);
    expect(() => {
      handle.update = () => {};
    }).toThrow(TypeError);
  });

  test('Reflect operations against the mounted namespace return false rather than throwing', () => {
    const context = {};

    provide(context, 'user', { id: 1 });

    expect(Reflect.set(context, 'user', { id: 2 })).toBe(false);
    expect(Reflect.defineProperty(context, 'user', { value: { id: 2 } })).toBe(false);
    expect(Reflect.deleteProperty(context, 'user')).toBe(false);
    expect(context.user).toEqual({ id: 1 });
  });
});

describe('lib - "context.provide" integration', () => {
  test('mounted through runSteps: writable via handle in step A, read-only in step B', async () => {
    const context = createContext(new Request('http://localhost/'));

    let handle;

    await runSteps(
      [
        async function stepA() {
          handle = this.provide('user', { id: 1, name: 'a' });
          handle.update({ name: 'b' });
          handle.seal();
          this.next();
        },
        async function stepB() {
          expect(this.user).toEqual({ id: 1, name: 'b' });

          expect(() => {
            this.user = { id: 2 };
          }).toThrow(TypeError);

          expect(() => handle.update({ id: 2 })).toThrow(Error);
        },
      ],
      context,
    );

    expect(context.user).toEqual({ id: 1, name: 'b' });
  });

  test('destructured context.provide still works (no reliance on this)', async () => {
    const context = createContext(new Request('http://localhost/'));
    const { provide: provideFromContext } = context;

    const handle = provideFromContext('user', { id: 1 });

    expect(context.user).toEqual({ id: 1 });
    handle.update({ id: 2 });
    expect(context.user).toEqual({ id: 2 });
  });
});
