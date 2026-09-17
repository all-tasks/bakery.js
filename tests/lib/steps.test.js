import { describe, expect, test } from 'vitest';

import runSteps from '#lib/steps';

describe('lib - function "runSteps"', async () => {
  test('validate arguments', async () => {
    await expect(runSteps()).rejects.toThrow();
    await expect(runSteps(true, true)).rejects.toThrow();
    await expect(runSteps([], true)).rejects.toThrow();
    await expect(runSteps([() => {}], true)).rejects.toThrow();
    await expect(runSteps([() => {}], {})).resolves.toBe(undefined);
  });

  test('run steps', async () => {
    const steps = [
      async function step1() {
        this.order.push(1);
        this.steps.next();
        this.order.push(1);
      },
      async function step2() {
        this.order.push(2);
        this.steps.next();
        this.order.push(2);
      },
      async function step3() {
        this.order.push(3);
        this.steps.next();
        this.order.push(3);
      },
    ];

    const context = { order: [] };

    await runSteps(steps, context);

    expect(context.order).toEqual([1, 2, 3, 3, 2, 1]);
  });

  test('throw error when next() is called more than once in the same step', async () => {
    const steps = [
      async function step1() {
        this.steps.next();
        this.steps.next();
      },
      async function step2() {
        this.steps.next();
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow();
  });

  test('steps props', async () => {
    const steps = [
      async function step1() {
        this.steps.next();
      },
      async function step2() {
        expect(this.steps.length).toBe(2);
        expect(this.steps.value).toEqual(steps);
        expect(this.steps.index).toBe(1);
        expect(this.steps.current).toBe(steps[1]);
        expect(this.steps.current.name).toBe('step2');
        this.steps.next();
      },
    ];

    runSteps(steps, {});
  });

  test("can'n edit steps props", async () => {
    let steps = [
      async function step1() {
        this.steps.length = 0;
        this.steps.next();
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow();
    steps = [
      async function step1() {
        this.steps.value = [];
        this.steps.next();
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow();
    steps = [
      async function step1() {
        this.steps.value.length = 0;
        this.steps.next();
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow();
    steps = [
      async function step1() {
        this.steps.value.push(() => {});
        this.steps.next();
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow();
    steps = [
      async function step1() {
        this.steps.index = 100;
        this.steps.next();
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow();
    steps = [
      async function step1() {
        this.steps.current = () => {};
        this.steps.next();
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow();
    steps = [
      async function step1() {
        this.steps.next = () => {};
        this.steps.next();
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow();
  });

  test('insert steps', async () => {
    const steps = [
      async function step1() {
        this.order.push(1);
        this.steps.next();
        this.order.push(1);
      },
      async function step2() {
        this.order.push(2);
        this.steps.insert(
          async function step2dot1() {
            this.order.push(2.1);
            this.steps.next();
            this.order.push(2.1);
          },
          async function step2dot2() {
            this.order.push(2.2);
            this.steps.next();
            this.order.push(2.2);
          },
        );
        this.steps.insert(async function step2dot3() {
          this.order.push(2.3);
          this.steps.next();
          this.order.push(2.3);
        });
        this.steps.next();
        this.order.push(2);
      },
      async function step3() {
        this.order.push(3);
        this.steps.next();
        this.order.push(3);
      },
    ];
    const context = { order: [] };

    await runSteps(steps, context);

    expect(context.order).toEqual([1, 2, 2.1, 2.2, 2.3, 3, 3, 2.3, 2.2, 2.1, 2, 1]);
  });

  test('insert arguments', async () => {
    const steps = [
      async function step1() {
        this.steps.insert();
        this.steps.next();
      },
      async function step2() {
        this.steps.next();
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow('steps must be a non-empty array of functions');
  });

  test('throw error', async () => {
    const steps = [
      async function step1() {
        throw new Error('error');
      },
    ];
    expect(runSteps(steps, {})).rejects.toThrow('error');
  });
});

describe('lib - function "runSteps" - step snapshot cache', async () => {
  const names = (snapshot) => snapshot.map((step) => step.name);

  test('shares one frozen snapshot across steps while nothing is inserted', async () => {
    const seen = [];

    const steps = [
      async function one(context) {
        seen.push(context.steps.value);
        await context.steps.next();
      },
      async function two(context) {
        seen.push(context.steps.value);
        await context.steps.next();
      },
      async function three(context) {
        seen.push(context.steps.value);
        await context.steps.next();
      },
    ];

    await runSteps(steps, {});

    expect(seen).toHaveLength(3);
    expect(seen[1]).toBe(seen[0]);
    expect(seen[2]).toBe(seen[0]);
    expect(names(seen[0])).toEqual(['one', 'two', 'three']);
    expect(Object.isFrozen(seen[0])).toBe(true);
  });

  test('an insert rebuilds the snapshot for the following steps only', async () => {
    const seen = {};
    let beforeInsert;

    async function injected(context) {
      seen.injected = context.steps.value;
      await context.steps.next();
    }

    const steps = [
      async function one(context) {
        beforeInsert = context.steps.value;
        context.steps.insert(injected);
        seen.sameStepAfterInsert = context.steps.value;
        await context.steps.next();
      },
      async function tail(context) {
        seen.tail = context.steps.value;
        await context.steps.next();
      },
    ];

    await runSteps(steps, {});

    // Inside the inserting step the snapshot is unchanged...
    expect(seen.sameStepAfterInsert).toBe(beforeInsert);
    expect(names(seen.sameStepAfterInsert)).toEqual(['one', 'tail']);

    // ...from the next step on it is rebuilt once and then shared again.
    expect(seen.injected).not.toBe(beforeInsert);
    expect(names(seen.injected)).toEqual(['one', 'injected', 'tail']);
    expect(seen.tail).toBe(seen.injected);
    expect(Object.isFrozen(seen.injected)).toBe(true);
  });

  test('length, index and current are recomputed per step even though value is shared', async () => {
    const rows = [];

    const steps = [
      async function one(context) {
        rows.push([context.steps.index, context.steps.current.name, context.steps.length]);
        await context.steps.next();
      },
      async function two(context) {
        rows.push([context.steps.index, context.steps.current.name, context.steps.length]);
        await context.steps.next();
      },
    ];

    await runSteps(steps, {});

    expect(rows).toEqual([
      [0, 'one', 2],
      [1, 'two', 2],
    ]);
  });

  test('value stays frozen in later and injected steps, so mutation still throws', async () => {
    const results = [];

    async function injected(context) {
      try {
        context.steps.value.push(() => {});
        results.push('accepted');
      } catch (error) {
        results.push(error.name);
      }
      await context.steps.next();
    }

    const steps = [
      async function one(context) {
        context.steps.insert(injected);
        await context.steps.next();
      },
      async function tail(context) {
        try {
          context.steps.value.length = 0;
          results.push('accepted');
        } catch (error) {
          results.push(error.name);
        }
        await context.steps.next();
      },
    ];

    await runSteps(steps, {});

    expect(results).toEqual(['TypeError', 'TypeError']);
  });

  test('a rejected insert adds no steps and leaves the chain intact', async () => {
    const order = [];
    const snapshots = [];

    const steps = [
      async function one(context) {
        order.push('one');
        expect(() => context.steps.insert()).toThrow(TypeError);
        expect(() => context.steps.insert(42)).toThrow(TypeError);
        expect(() => context.steps.insert(() => {}, 'nope')).toThrow(TypeError);
        snapshots.push(names(context.steps.value));
        await context.steps.next();
      },
      async function two(context) {
        order.push('two');
        snapshots.push(names(context.steps.value));
        await context.steps.next();
      },
    ];

    await runSteps(steps, {});

    expect(order).toEqual(['one', 'two']);
    expect(snapshots).toEqual([
      ['one', 'two'],
      ['one', 'two'],
    ]);
  });

  test('inserting from the last step appends after it and the appended step runs', async () => {
    const order = [];
    let snapshotInInjected;

    async function injected(context) {
      order.push('injected');
      snapshotInInjected = context.steps.value;
      await context.steps.next();
    }

    const steps = [
      async function only(context) {
        order.push('only');
        context.steps.insert(injected);
        await context.steps.next();
      },
    ];

    await runSteps(steps, {});

    expect(order).toEqual(['only', 'injected']);
    expect(names(snapshotInInjected)).toEqual(['only', 'injected']);
    expect(snapshotInInjected[1]).toBe(injected);
  });

  test('an injected step can insert further steps and every snapshot stays consistent', async () => {
    const order = [];
    const snapshots = [];

    async function second(context) {
      order.push('second');
      snapshots.push(names(context.steps.value));

      context.steps.insert(async function third(inner) {
        order.push('third');
        snapshots.push(names(inner.steps.value));
        await inner.steps.next();
      });

      await context.steps.next();
    }

    const steps = [
      async function first(context) {
        order.push('first');
        snapshots.push(names(context.steps.value));
        context.steps.insert(second);
        await context.steps.next();
      },
      async function tail(context) {
        order.push('tail');
        snapshots.push(names(context.steps.value));
        await context.steps.next();
      },
    ];

    await runSteps(steps, {});

    expect(order).toEqual(['first', 'second', 'third', 'tail']);
    expect(snapshots).toEqual([
      ['first', 'tail'],
      ['first', 'second', 'tail'],
      ['first', 'second', 'third', 'tail'],
      ['first', 'second', 'third', 'tail'],
    ]);
  });

  test('several inserts in one step accumulate in order and rebuild once', async () => {
    const order = [];
    const identities = [];

    async function injectedA(context) {
      order.push('A');
      identities.push(context.steps.value);
      await context.steps.next();
    }

    async function injectedB(context) {
      order.push('B');
      identities.push(context.steps.value);
      await context.steps.next();
    }

    const steps = [
      async function one(context) {
        order.push('one');
        context.steps.insert(injectedA);
        context.steps.insert(injectedB);
        await context.steps.next();
      },
      async function tail(context) {
        order.push('tail');
        identities.push(context.steps.value);
        await context.steps.next();
      },
    ];

    await runSteps(steps, {});

    expect(order).toEqual(['one', 'A', 'B', 'tail']);
    expect(names(identities[0])).toEqual(['one', 'injectedA', 'injectedB', 'tail']);
    expect(identities[1]).toBe(identities[0]);
    expect(identities[2]).toBe(identities[0]);
  });

  test('an insert mid-chain keeps the step order and the onion unwind intact', async () => {
    const order = [];

    const steps = [
      async function one(context) {
        order.push('1 >');
        context.steps.insert(
          async function oneDotOne(inner) {
            order.push('1.1 >');
            await inner.steps.next();
            order.push('< 1.1');
          },
          async function oneDotTwo(inner) {
            order.push('1.2 >');
            await inner.steps.next();
            order.push('< 1.2');
          },
        );
        await context.steps.next();
        order.push('< 1');
      },
      async function two(context) {
        order.push('2 >');
        await context.steps.next();
        order.push('< 2');
      },
    ];

    await runSteps(steps, {});

    expect(order).toEqual(['1 >', '1.1 >', '1.2 >', '2 >', '< 2', '< 1.2', '< 1.1', '< 1']);
  });

  test('a chain that inserts on every step keeps every snapshot correct', async () => {
    const observed = [];
    const DEPTH = 8;

    function makeStep(depth) {
      return async function step(context) {
        observed.push(context.steps.value.length);

        if (depth < DEPTH) {
          context.steps.insert(makeStep(depth + 1));
        }

        await context.steps.next();
      };
    }

    await runSteps([makeStep(0)], {});

    expect(observed).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test('every runSteps call keeps its own snapshot cache', async () => {
    const seen = [];

    const steps = [
      async function one(context) {
        seen.push(context.steps.value);
        await context.steps.next();
      },
    ];

    await runSteps(steps, {});
    await runSteps(steps, {});

    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
    expect(names(seen[1])).toEqual(names(seen[0]));
  });

  test('concurrent runs do not share a snapshot cache', async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const seen = [];

    const steps = [
      async function one(context) {
        seen.push(context.steps.value);
        await gate;
        await context.steps.next();
      },
    ];

    const first = runSteps(steps, {});
    const second = runSteps(steps, {});

    release();

    await Promise.all([first, second]);

    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
  });

  test('the original steps array is never exposed or mutated', async () => {
    const steps = [
      async function one(context) {
        context.steps.insert(async function injected(inner) {
          await inner.steps.next();
        });
        await context.steps.next();
      },
      async function two(context) {
        await context.steps.next();
      },
    ];
    const original = [...steps];

    await runSteps(steps, {});

    expect(steps).toEqual(original);
    expect(steps).toHaveLength(2);
  });
});
