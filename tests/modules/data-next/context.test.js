import { describe, expect, test } from 'bun:test';

import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '../../../modules/data-next/index.js';

describe('data-next context()', () => {
  test('injects a frozen command-only model view into a real step', async () => {
    const data = new Data({ name: 'events', dialect: 'sqlite', file: ':memory:' });
    const auditLog = data.model('auditLog', { fields: { action: 'string' } });
    await data.open();
    const context = createContext(new Request('http://localhost/'));
    await runSteps(
      [
        data.context(),
        async (current) => {
          expect(Object.isFrozen(current.events)).toBe(true);
          expect(Object.isFrozen(current.events.auditLog)).toBe(true);
          expect(Object.keys(current.events.auditLog).sort()).toEqual([
            'create',
            'deleteById',
            'findById',
            'findMany',
            'findOne',
            'updateById',
          ]);
          const row = await current.events.auditLog.create({ action: 'login' });
          expect(await current.events.auditLog.findById(row.id)).toMatchObject({ action: 'login' });
          expect(() => {
            current.events = {};
          }).toThrow(TypeError);
        },
      ],
      context,
    );
    expect(context.events.auditLog).not.toBe(auditLog);
    await data.close();
  });

  test('rejects reserved and duplicate context keys synchronously', async () => {
    const data = new Data({ name: 'events', dialect: 'sqlite', file: ':memory:' });
    expect(() => data.context({ as: 'request' })).toThrow(TypeError);
    const step = data.context();
    const context = createContext(new Request('http://localhost/'));
    await runSteps([step], context);
    await expect(runSteps([step], context)).rejects.toThrow(/already taken/);
  });
});
