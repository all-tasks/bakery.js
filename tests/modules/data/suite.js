// runDialectSuite - the single source of truth for modules/data's channel-1/channel-2 behavior
// contract (see modules/data/README.md + docs.local/P0906-data-permission-module-design.md §7/§8,
// and docs.local/V0907-data-phase1-implementation-recap.md's "codex review" sections for the
// BLOCKER -> test traceability tables). Every test builds its own `Data()` + fresh database via
// `makeConfig()` and closes it in `finally` - no state is shared across tests.
//
// Sync vs async assertions (codex review round 1, B-05; extended round 2, B-02): every public
// method that can fail on a bad *argument* - Model's CRUD, and now Data's connect/close/db()'s
// raw.sql/run/transaction too - rejects synchronously (see the corresponding source files' headers
// for why). Those are asserted with `expect(() => call).toThrow(...)`, never `.rejects`. A
// `DataError` that can only be determined by actually touching storage (not_found/conflict/
// unique_violation/schema_drift/not_connected/invalid_data/unsupported) is still genuinely
// asynchronous and uses `.rejects`.
//
// Cross-dialect reusability (codex review round 2, D-01): only tests that call `model.xxx()`/
// `data.xxx()` through the public channel-1/lifecycle API are unconditional - those never embed
// any dialect-specific SQL and are exactly what Phase 2's postgres/mongo runs of this same suite
// would need to pass unmodified. Tests that inherently need native/raw access (channel 2 itself,
// deliberately drifting/corrupting a table, a CHECK constraint channel 1 has no knowledge of) are
// grouped under "native fixtures" below and only run when the caller supplies a `nativeFixtures`
// implementation (dialect.test.js supplies sqlite's); a future pg/mongo run either supplies its own
// native fixtures object or leaves that whole group skipped, without needing to touch a single
// assertion in the unconditional groups above it.
//
// Completed in round 4 (D-01): the "native fixtures" group is no longer *partly* fixture-based.
// Every remaining native access goes through a fixture (including starting a raw transaction and
// reading a column's undecoded storage value), and assertions about sqlite's own type system - the
// literal TEXT/INTEGER/REAL column types - moved to dialect.test.js's sqlite-specific describe.
// What is left here is only what every dialect must answer identically, so supplying a Phase 2
// `nativeFixtures` enables this group rather than breaking it.

// biome-ignore lint/style/noExcessiveLinesPerFile: frozen legacy debt, see docs.local size budget
import { describe, expect, spyOn, test } from 'bun:test';
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data, { DataError } from '#modules/data';
// White-box import of an internal module (not re-exported from '#modules/data') to unit-test
// createId()'s own format/ordering contract directly, independent of Model's create() flow (its
// injected `now` only feeds createdAt/updatedAt, not the id's own embedded time - see id.ts).
import { createId } from '../../../modules/data/id.js';

const BASE_FIELDS = {
  name: 'string',
  nickname: 'string?',
  age: 'number',
  active: 'boolean',
  tags: ['string'],
  meta: 'json',
};

function makeClock(start = 1_700_000_000_000) {
  let current = start;
  return () => {
    current += 1;
    return current;
  };
}

/** id's time prefix is millisecond-resolution and not monotonic within the same ms (see id.ts),
 *  so tests asserting default (id asc) ordering across back-to-back create() calls need a
 *  strictly-increasing injected id generator instead of relying on wall-clock timing. */
function makeSequentialId(prefix = 'seq') {
  let counter = 0;
  return () => {
    counter += 1;
    return `${prefix}${String(counter).padStart(8, '0')}`;
  };
}

/** Yields a full macrotask tick - used to let a paused `transaction()` callback actually reach its
 *  internal await point before a test tries to race an operation against it (C-01/C-02 tests). */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function runDialectSuite(dialectName, makeConfig, options = {}) {
  const { skip = false, skipReason, nativeFixtures } = options;
  const label = `module "data" - dialect "${dialectName}" compliance suite${
    skip && skipReason ? ` (skipped: ${skipReason})` : ''
  }`;
  const suiteDescribe = skip ? describe.skipIf(true) : describe;

  suiteDescribe(label, () => {
    async function setup(modelOverrides = {}, scopeOptions = {}) {
      const data = new Data();
      data.register(makeConfig());
      await data.connect();
      const scope = data.scope('demo', { database: 'main', ...scopeOptions });
      const model = scope.model('item', {
        fields: BASE_FIELDS,
        indexes: [{ fields: ['name'], unique: true }],
        ...modelOverrides,
      });
      return { data, scope, model };
    }

    function sample(overrides = {}) {
      return { name: 'a', age: 1, active: true, tags: ['x'], meta: { k: 1 }, ...overrides };
    }

    // -----------------------------------------------------------------------------------------
    // basic CRUD
    // -----------------------------------------------------------------------------------------

    test('create() returns the full row with automatic fields', async () => {
      // A-02: no bare Date.now() - inject a deterministic clock and assert exact values instead
      // of comparing against the wall clock.
      const clock = makeClock();
      const { data, model } = await setup({ now: clock });
      try {
        const row = await model.create(sample());
        expect(typeof row.id).toBe('string');
        expect(row.id.length).toBeGreaterThan(0);
        expect(row.revision).toBe(1);
        expect(row.createdAt).toBe(1_700_000_000_001);
        expect(row.createdAt).toBe(row.updatedAt);
        expect(row.nickname).toBeNull();
        expect(row.tags).toEqual(['x']);
        expect(row.meta).toEqual({ k: 1 });
      } finally {
        await data.close();
      }
    });

    test('create() rejects id/revision/createdAt/updatedAt overrides synchronously (B-05)', async () => {
      const { data, model } = await setup();
      try {
        expect(() => model.create(sample({ id: 'nope' }))).toThrow(TypeError);
        expect(() => model.create(sample({ revision: 5 }))).toThrow(TypeError);
        expect(() => model.create(sample({ createdAt: 1 }))).toThrow(TypeError);
        expect(() => model.create(sample({ updatedAt: 1 }))).toThrow(TypeError);
      } finally {
        await data.close();
      }
    });

    test('create() rejects unknown fields and missing required fields synchronously (B-05)', async () => {
      const { data, model } = await setup();
      try {
        expect(() => model.create(sample({ bogus: 1 }))).toThrow(TypeError);
        const { name, ...withoutName } = sample();
        expect(() => model.create(withoutName)).toThrow(TypeError);
      } finally {
        await data.close();
      }
    });

    test('findById()/findOne() hit and miss', async () => {
      const { data, model } = await setup();
      try {
        const created = await model.create(sample());
        expect(await model.findById(created.id)).toEqual(created);
        expect(await model.findById('does-not-exist')).toBeNull();
        expect(await model.findOne({ where: { name: 'a' } })).toEqual(created);
        expect(await model.findOne({ where: { name: 'nope' } })).toBeNull();
      } finally {
        await data.close();
      }
    });

    test('findMany() supports orderBy/limit/offset and defaults', async () => {
      const { data, model } = await setup({ id: makeSequentialId() });
      try {
        await model.create(sample({ name: 'a', age: 3 }));
        await model.create(sample({ name: 'b', age: 1 }));
        await model.create(sample({ name: 'c', age: 2 }));

        const byIdAsc = await model.findMany();
        expect(byIdAsc.map((r) => r.name)).toEqual(['a', 'b', 'c']);

        const byAgeAsc = await model.findMany({ orderBy: { age: 'asc' } });
        expect(byAgeAsc.map((r) => r.name)).toEqual(['b', 'c', 'a']);

        const paged = await model.findMany({ orderBy: { age: 'asc' }, limit: 1, offset: 1 });
        expect(paged.map((r) => r.name)).toEqual(['c']);
      } finally {
        await data.close();
      }
    });

    test('count()/exists()', async () => {
      const { data, model } = await setup();
      try {
        expect(await model.count()).toBe(0);
        expect(await model.exists({ where: { name: 'a' } })).toBe(false);
        await model.create(sample());
        expect(await model.count()).toBe(1);
        expect(await model.exists({ where: { name: 'a' } })).toBe(true);
        expect(await model.count({ where: { name: 'nope' } })).toBe(0);
      } finally {
        await data.close();
      }
    });

    test('default id() generator: Crockford base32, 26 chars, lexicographically time-ordered (D-01)', () => {
      const early = createId(1_600_000_000_000);
      const late = createId(1_700_000_000_000);
      // cspell:disable-next-line
      const pattern = /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{26}$/;
      expect(early).toMatch(pattern);
      expect(late).toMatch(pattern);
      expect(early < late).toBe(true);
    });

    // -----------------------------------------------------------------------------------------
    // createMany / update / updateById / delete
    // -----------------------------------------------------------------------------------------

    test('createMany() rejects a non-array/empty argument or an invalid item synchronously (B-05)', async () => {
      const { data, model } = await setup();
      try {
        expect(() => model.createMany([])).toThrow(TypeError);
        expect(() => model.createMany('nope')).toThrow(TypeError);
        expect(() => model.createMany([sample({ name: 'a' }), { bogus: 1 }])).toThrow(TypeError);
      } finally {
        await data.close();
      }
    });

    test('createMany() inserts every row and returns them all', async () => {
      const { data, model } = await setup();
      try {
        const rows = await model.createMany([sample({ name: 'a' }), sample({ name: 'b' })]);
        expect(rows).toHaveLength(2);
        expect(await model.count()).toBe(2);
      } finally {
        await data.close();
      }
    });

    test('createMany() rolls the whole batch back on a storage-level failure', async () => {
      const { data, model } = await setup();
      try {
        await expect(
          model.createMany([sample({ name: 'x' }), sample({ name: 'x' })]),
        ).rejects.toBeInstanceOf(DataError);
        expect(await model.count()).toBe(0);
      } finally {
        await data.close();
      }
    });

    test('update() affected/row semantics + revision/updatedAt maintenance', async () => {
      const clock = makeClock();
      const { data, model } = await setup({ now: clock });
      try {
        const created = await model.create(sample());

        const miss = await model.update({ where: { name: 'nope' } }, { age: 2 });
        expect(miss).toEqual({ affected: 0 });

        const hit = await model.update({ where: { id: created.id } }, { age: 2 });
        expect(hit.affected).toBe(1);
        expect(hit.row.age).toBe(2);
        expect(hit.row.revision).toBe(2);
        expect(hit.row.createdAt).toBe(created.createdAt);
        expect(hit.row.updatedAt).toBeGreaterThan(created.updatedAt);
      } finally {
        await data.close();
      }
    });

    test('update(): affected > 1 does not return a row (C-02 return-shape contract)', async () => {
      const { data, model } = await setup();
      try {
        await model.create(sample({ name: 'a', active: true }));
        await model.create(sample({ name: 'b', active: true }));
        const result = await model.update({ where: { active: true } }, { active: false });
        expect(result.affected).toBe(2);
        expect(result.row).toBeUndefined();
      } finally {
        await data.close();
      }
    });

    test('update(): can explicitly patch a nullable field to null', async () => {
      const { data, model } = await setup();
      try {
        const created = await model.create(sample({ nickname: 'ace' }));
        const { row } = await model.update({ where: { id: created.id } }, { nickname: null });
        expect(row.nickname).toBeNull();
      } finally {
        await data.close();
      }
    });

    test('update() rejects patching id/revision/createdAt/updatedAt synchronously (B-05)', async () => {
      const { data, model } = await setup();
      try {
        const created = await model.create(sample());
        expect(() => model.update({ where: { id: created.id } }, { id: 'x' })).toThrow(TypeError);
        expect(() => model.update({ where: { id: created.id } }, { revision: 9 })).toThrow(
          TypeError,
        );
        expect(() => model.update({ where: { id: created.id } }, { createdAt: 1 })).toThrow(
          TypeError,
        );
        expect(() => model.update({ where: { id: created.id } }, { updatedAt: 1 })).toThrow(
          TypeError,
        );
      } finally {
        await data.close();
      }
    });

    test('update()/delete(): an omitted `where` is rejected synchronously; explicit {where:{}} means "everything" (B-02)', async () => {
      const { data, model } = await setup();
      try {
        await model.create(sample({ name: 'a' }));
        await model.create(sample({ name: 'b' }));

        expect(() => model.update({}, { age: 2 })).toThrow(TypeError);
        expect(() => model.update({ where: null }, { age: 2 })).toThrow(TypeError);
        expect(() => model.delete({})).toThrow(TypeError);

        const result = await model.update({ where: {} }, { age: 9 });
        expect(result.affected).toBe(2);
        expect(await model.count()).toBe(2);

        const deleted = await model.delete({ where: {} });
        expect(deleted).toBe(2);
        expect(await model.count()).toBe(0);
      } finally {
        await data.close();
      }
    });

    test('update() treats undefined as "leave alone" and whole-field-replaces arrays/json', async () => {
      const { data, model } = await setup();
      try {
        const created = await model.create(sample({ tags: ['a', 'b'], meta: { x: 1, y: 2 } }));
        const { row } = await model.update(
          { where: { id: created.id } },
          { age: undefined, tags: ['c'], meta: { z: 3 } },
        );
        expect(row.age).toBe(created.age);
        expect(row.tags).toEqual(['c']);
        expect(row.meta).toEqual({ z: 3 });
      } finally {
        await data.close();
      }
    });

    test('updateById() optimistic locking: conflict vs not_found', async () => {
      const { data, model } = await setup();
      try {
        const created = await model.create(sample());

        await expect(
          model.updateById(created.id, { age: 2 }, { revision: created.revision + 1 }),
        ).rejects.toMatchObject({ code: 'conflict' });

        await expect(
          model.updateById('does-not-exist', { age: 2 }, { revision: 1 }),
        ).rejects.toMatchObject({ code: 'not_found' });

        await expect(model.updateById('does-not-exist', { age: 2 })).rejects.toMatchObject({
          code: 'not_found',
        });

        const ok = await model.updateById(created.id, { age: 2 }, { revision: created.revision });
        expect(ok.affected).toBe(1);
        expect(ok.row.revision).toBe(2);
      } finally {
        await data.close();
      }
    });

    test('updateById() rejects a non-integer revision synchronously (B-05)', async () => {
      const { data, model } = await setup();
      try {
        const created = await model.create(sample());
        expect(() => model.updateById(created.id, { age: 2 }, { revision: 1.5 })).toThrow(
          TypeError,
        );
        expect(() => model.updateById(created.id, { age: 2 }, { revision: 'x' })).toThrow(
          TypeError,
        );
      } finally {
        await data.close();
      }
    });

    test('delete()/deleteById() never throw on zero matches', async () => {
      const { data, model } = await setup();
      try {
        expect(await model.delete({ where: { name: 'nope' } })).toBe(0);
        expect(await model.deleteById('nope')).toBe(0);

        const created = await model.create(sample());
        expect(await model.deleteById(created.id)).toBe(1);
        expect(await model.findById(created.id)).toBeNull();
      } finally {
        await data.close();
      }
    });

    test('update()/delete(): concurrent writes to different rows never mix results (C-02)', async () => {
      const { data, model } = await setup();
      try {
        const a = await model.create(sample({ name: 'a', age: 1 }));
        const b = await model.create(sample({ name: 'b', age: 2 }));

        const [resultA, resultB] = await Promise.all([
          model.update({ where: { id: a.id } }, { age: 100 }),
          model.update({ where: { id: b.id } }, { age: 200 }),
        ]);

        expect(resultA.row.id).toBe(a.id);
        expect(resultA.row.age).toBe(100);
        expect(resultB.row.id).toBe(b.id);
        expect(resultB.row.age).toBe(200);
      } finally {
        await data.close();
      }
    });

    test('update(): concurrent writes to the SAME row each get their own, non-torn result (C-02, same-id repro, D-02)', async () => {
      // Round 1's C-02 regression used two *different* ids, which never actually exercised the
      // original race (two statements targeting the same row, one `RETURNING` the other's data) -
      // codex review round 2, D-02. This targets one row from both concurrent calls.
      const { data, model } = await setup();
      try {
        const created = await model.create(sample({ name: 'a', age: 1 }));
        const [r1, r2] = await Promise.all([
          model.update({ where: { id: created.id } }, { age: 10 }),
          model.update({ where: { id: created.id } }, { age: 20 }),
        ]);
        expect(r1.affected).toBe(1);
        expect(r2.affected).toBe(1);
        // Each call's own RETURNING-derived row must reflect a real, distinct state of the row
        // (sequential revisions) - never the same revision handed to both callers, and never one
        // call observing the effect of the other's write as if it were its own.
        expect(new Set([r1.row.revision, r2.row.revision]).size).toBe(2);
        expect([r1.row.age, r2.row.age].sort()).toEqual([10, 20]);

        const final = await model.findById(created.id);
        expect(final.revision).toBe(3); // create() -> 1, two successful updates -> 3
        expect([r1.row.age, r2.row.age]).toContain(final.age);
      } finally {
        await data.close();
      }
    });

    test('updateById(revision): a concurrent delete of the same row does not turn a real conflict into not_found (C-04, D-02)', async () => {
      // Repeated because this is a race - a single pass could pass by luck even with the old,
      // broken two-step (patch then separate exists()) implementation.
      const { data, model } = await setup();
      try {
        for (let i = 0; i < 20; i += 1) {
          const row = await model.create(sample({ name: `row-${i}` }));
          const [updateOutcome] = await Promise.allSettled([
            model.updateById(row.id, { age: 2 }, { revision: row.revision + 999 }),
            model.deleteById(row.id),
          ]);
          expect(updateOutcome.status).toBe('rejected');
          expect(updateOutcome.reason).toMatchObject({ code: 'conflict' });
        }
      } finally {
        await data.close();
      }
    });

    // -----------------------------------------------------------------------------------------
    // where DSL whitelist
    // -----------------------------------------------------------------------------------------

    test('where: equality, in, has, startsWith (with escaping and wildcard decoys, D-02)', async () => {
      const { data, model } = await setup({ id: makeSequentialId() });
      try {
        await model.create(sample({ name: 'alpha', tags: ['red', 'blue'] }));
        await model.create(sample({ name: 'beta', tags: ['green'] }));
        await model.create(sample({ name: '50%_off\\deal', tags: [] }));
        // Decoys: a naive, unescaped `LIKE prefix || '%'` would treat `%`/`_` in the *search*
        // prefix as wildcards, so these rows would wrongly match a search for a literal `%`/`_`
        // unless the implementation actually escapes them (codex review round 2, D-02: the round-1
        // test had no row that would incorrectly match if escaping were silently broken).
        await model.create(sample({ name: 'ab%cd', tags: [] })); // literal '%' target
        await model.create(sample({ name: 'abXYcd', tags: [] })); // decoy: matches unescaped 'ab%'
        await model.create(sample({ name: 'a_b', tags: [] })); // literal '_' target
        await model.create(sample({ name: 'aZb', tags: [] })); // decoy: matches unescaped 'a_'

        expect((await model.findMany({ where: { name: 'alpha' } })).map((r) => r.name)).toEqual([
          'alpha',
        ]);

        expect(
          (await model.findMany({ where: { name: { in: ['alpha', 'beta'] } } })).map((r) => r.name),
        ).toEqual(['alpha', 'beta']);
        expect(() => model.findMany({ where: { name: { in: [] } } })).toThrow(TypeError);

        expect(
          (await model.findMany({ where: { tags: { has: 'red' } } })).map((r) => r.name),
        ).toEqual(['alpha']);
        expect(await model.findMany({ where: { tags: { has: 'missing' } } })).toEqual([]);

        expect(
          (await model.findMany({ where: { name: { startsWith: 'al' } } })).map((r) => r.name),
        ).toEqual(['alpha']);

        // literal-match escaping: a naive LIKE without ESCAPE would treat "%"/"_" as wildcards.
        expect(
          (await model.findMany({ where: { name: { startsWith: '50%_off\\' } } })).map(
            (r) => r.name,
          ),
        ).toEqual(['50%_off\\deal']);
        expect(await model.findMany({ where: { name: { startsWith: '50x' } } })).toEqual([]);

        // '%' decoy: only the row whose name literally starts with "ab%" matches - the decoy row
        // "abXYcd" (which an unescaped `LIKE 'ab%%'` would also match) must not appear.
        expect(
          (await model.findMany({ where: { name: { startsWith: 'ab%' } } })).map((r) => r.name),
        ).toEqual(['ab%cd']);

        // '_' decoy: only "a_b" matches a literal "a_" prefix - "aZb" (which an unescaped
        // `LIKE 'a_%'` would also match, since `_` matches any single character) must not appear.
        expect(
          (await model.findMany({ where: { name: { startsWith: 'a_' } } })).map((r) => r.name),
        ).toEqual(['a_b']);
      } finally {
        await data.close();
      }
    });

    test('where: unknown field / json field / bad array shape are rejected synchronously (B-05)', async () => {
      const { data, model } = await setup();
      try {
        expect(() => model.findMany({ where: { bogus: 1 } })).toThrow(TypeError);
        expect(() => model.findMany({ where: { meta: { k: 1 } } })).toThrow(TypeError);
        expect(() => model.findMany({ where: { tags: 'x' } })).toThrow(TypeError);
        expect(() => model.findMany({ where: { tags: { startsWith: 'x' } } })).toThrow(TypeError);
      } finally {
        await data.close();
      }
    });

    test('where: { field: null } matches IS NULL, empty where matches everything', async () => {
      const { data, model } = await setup();
      try {
        const withNick = await model.create(sample({ name: 'a', nickname: 'ace' }));
        const withoutNick = await model.create(sample({ name: 'b' }));

        expect((await model.findMany({ where: { nickname: null } })).map((r) => r.id)).toEqual([
          withoutNick.id,
        ]);
        expect((await model.findMany({ where: { nickname: 'ace' } })).map((r) => r.id)).toEqual([
          withNick.id,
        ]);
        expect((await model.findMany({})).map((r) => r.id).sort()).toEqual(
          [withNick.id, withoutNick.id].sort(),
        );

        expect(() => model.findMany({ where: { name: null } })).toThrow(TypeError);
      } finally {
        await data.close();
      }
    });

    test('findMany(): limit defaults to 50, rejects over 200, rejects negative offset (all synchronous, B-05)', async () => {
      const { data, model } = await setup();
      try {
        expect(() => model.findMany({ limit: 201 })).toThrow(TypeError);
        expect(() => model.findMany({ limit: 0 })).toThrow(TypeError);
        expect(() => model.findMany({ offset: -1 })).toThrow(TypeError);
        // Default-limit behavior is exercised structurally: 51 rows, expect exactly 50 back.
        await model.createMany(
          Array.from({ length: 51 }, (_unused, index) => sample({ name: `n${index}` })),
        );
        expect(await model.findMany()).toHaveLength(50);
      } finally {
        await data.close();
      }
    });

    // -----------------------------------------------------------------------------------------
    // unique index, patch replacement, round-trips
    // -----------------------------------------------------------------------------------------

    test('unique index violation surfaces as DataError("unique_violation") with cause', async () => {
      const { data, model } = await setup();
      try {
        await model.create(sample({ name: 'dup' }));
        try {
          await model.create(sample({ name: 'dup' }));
          throw new Error('expected create() to throw');
        } catch (error) {
          expect(error).toBeInstanceOf(DataError);
          expect(error.code).toBe('unique_violation');
          expect(error.cause).toBeDefined();
        }
      } finally {
        await data.close();
      }
    });

    test('json/array/boolean/nullable round-trip through storage unchanged', async () => {
      const { data, model } = await setup();
      try {
        const nested = { a: [1, 2, { b: 'c' }], d: null };
        const created = await model.create(
          sample({ meta: nested, tags: ['x', 'y', 'z'], active: false, nickname: null }),
        );
        const reloaded = await model.findById(created.id);
        expect(reloaded.meta).toEqual(nested);
        expect(reloaded.tags).toEqual(['x', 'y', 'z']);
        expect(reloaded.active).toBe(false);
        expect(reloaded.nickname).toBeNull();
      } finally {
        await data.close();
      }
    });

    test('non-nullable field rejects null synchronously, nullable field accepts null (B-05)', async () => {
      const { data, model } = await setup();
      try {
        expect(() => model.create(sample({ name: null }))).toThrow(TypeError);
        const row = await model.create(sample({ nickname: null }));
        expect(row.nickname).toBeNull();
      } finally {
        await data.close();
      }
    });

    test('create()/update(): JSON fields reject undefined/functions/symbols/NaN/Infinity/BigInt/circular refs synchronously (B-01/B-03)', async () => {
      const { data, model } = await setup();
      try {
        expect(() => model.create(sample({ meta: { a: undefined } }))).toThrow(TypeError);
        expect(() => model.create(sample({ meta: { a: () => {} } }))).toThrow(TypeError);
        expect(() => model.create(sample({ meta: { a: Symbol('x') } }))).toThrow(TypeError);
        expect(() => model.create(sample({ meta: { a: Number.NaN } }))).toThrow(TypeError);
        expect(() => model.create(sample({ meta: { a: Number.POSITIVE_INFINITY } }))).toThrow(
          TypeError,
        );
        expect(() => model.create(sample({ meta: { a: 10n } }))).toThrow(TypeError);
        expect(() => model.create(sample({ meta: [undefined] }))).toThrow(TypeError);

        const circular = {};
        circular.self = circular;
        expect(() => model.create(sample({ meta: circular }))).toThrow(TypeError);

        const created = await model.create(sample());
        expect(() =>
          model.update({ where: { id: created.id } }, { meta: { a: Number.NaN } }),
        ).toThrow(TypeError);
      } finally {
        await data.close();
      }
    });

    test('create(): a boxed BigInt inside JSON is rejected synchronously, not after the promise resolves (B-01)', async () => {
      // codex review round 2, B-01: `Object(1n)` has typeof 'object', not 'bigint', and (unlike a
      // primitive bigint) has no own enumerable properties for a naive recursive walk to trip
      // over - it used to sail through validation and only fail later, asynchronously, inside
      // dialects/sqlite.ts's own `JSON.stringify` call during the actual write.
      const { data, model } = await setup();
      try {
        let synchronouslyThrew = false;
        try {
          model.create(sample({ meta: { boxed: Object(1n) } }));
        } catch (error) {
          synchronouslyThrew = error instanceof TypeError;
        }
        expect(synchronouslyThrew).toBe(true);
      } finally {
        await data.close();
      }
    });

    test('create(): two independent (non-circular) references to the same shared object are valid JSON (B-01)', async () => {
      // codex review round 2, B-01: the round-1 cycle detector never removed a visited object
      // from its "seen" set, so `{ left: shared, right: shared }` - which `JSON.stringify` itself
      // serializes without complaint - was misreported as circular the second time it was visited.
      const { data, model } = await setup();
      try {
        const shared = { x: 1 };
        const row = await model.create(sample({ meta: { left: shared, right: shared } }));
        expect(row.meta).toEqual({ left: { x: 1 }, right: { x: 1 } });
      } finally {
        await data.close();
      }
    });

    test('create(): an object with a custom toJSON() is validated via its toJSON() result (B-01)', async () => {
      // A `Date` is the everyday example (`toJSON()` returns an ISO string) - validating the raw
      // object's own enumerable properties instead (there are none) or rejecting it outright would
      // both be wrong, since `JSON.stringify` itself happily serializes it via `toJSON()`.
      const { data, model } = await setup();
      try {
        const row = await model.create(sample({ meta: new Date(0) }));
        expect(row.meta).toBe('1970-01-01T00:00:00.000Z');
      } finally {
        await data.close();
      }
    });

    test('create()/update(): a self-returning toJSON() is not misreported as circular (B-01, D-02)', async () => {
      // `toJSON(){ return this }` is legal and accepted by the real `JSON.stringify` (which never
      // re-invokes `toJSON` on its own result) - a cycle detector that adds the object to its
      // "seen" stack *before* calling `toJSON()` would instead see the same object come back from
      // its own accessor and misreport it as a circular reference.
      const { data, model } = await setup();
      try {
        const selfReturning = { value: 'created' };
        selfReturning.toJSON = function toJSON() {
          return this;
        };
        const created = await model.create(sample({ meta: selfReturning }));
        expect(created.meta).toEqual({ value: 'created' });

        const patched = { value: 'patched' };
        patched.toJSON = function toJSON() {
          return this;
        };
        const { row } = await model.update({ where: { id: created.id } }, { meta: patched });
        expect(row.meta).toEqual({ value: 'patched' });
      } finally {
        await data.close();
      }
    });

    // -----------------------------------------------------------------------------------------
    // prototype-pollution-safe internal storage (B-03)
    // -----------------------------------------------------------------------------------------

    test('model()/context(): a field or model literally named "__proto__" does not corrupt row/view objects (B-03)', async () => {
      const data = new Data();
      data.register(makeConfig());
      try {
        const scope = data.scope('protoScope', { database: 'main' });
        // A field named "__proto__" is a syntactically valid identifier - nothing in the where/
        // field-name whitelist has a reason to reject it - so it must be safe to actually use.
        // Computed keys (`['__proto__']`) are required here and below: a *literal* `{ __proto__:
        // v }` key in an object literal is special ECMAScript syntax that sets the object's own
        // prototype (or, for a non-object value like these strings, is silently ignored) instead
        // of creating an own property - it is not the same hazard this fix addresses (that one is
        // about *bracket-assignment* on an already-constructed object, `obj[key] = value`, which
        // this test's `['__proto__']` computed keys correctly emulate for the create() input).
        const fieldModel = scope.model('withProtoField', { fields: { ['__proto__']: 'string' } });
        const row = await fieldModel.create({ ['__proto__']: 'value' });
        // Row objects are built with `Object.create(null)` internally (see Model.ts/sqlite.ts) -
        // no special accessor is in play, so this is just an ordinary own property read.
        expect(Reflect.get(row, '__proto__')).toBe('value');
        expect(await fieldModel.findById(row.id)).toEqual(row);

        // A model literally named "__proto__" is likewise only required to be a non-empty string.
        const protoModel = scope.model('__proto__', { fields: { name: 'string' } });
        const created = await protoModel.create({ name: 'x' });

        const step = data.context();
        let seen;
        await runSteps(
          [
            step,
            (context) => {
              seen = context.data;
              return context.steps.next();
            },
          ],
          createContext(new Request('http://local.test/')),
        );
        // `context.data` itself ends up as an ordinary object again here - `context.provide()`
        // internally spreads the view (`{ ...initial }`, see lib/provide.ts) into a fresh object,
        // and spreading an own "__proto__" *data property* copies it as a normal property without
        // re-triggering the exotic setter (verified: unlike direct bracket-assignment on a `{}`
        // literal, object-spread's `CopyDataProperties` does not consult the source's accessors).
        // The actual hazard this fix addresses is `Data.ts#context()`'s own `view[modelName] = …`
        // bracket assignment right before that spread - and it worked, since both models below are
        // present and undamaged.
        expect(Object.keys(seen).sort()).toEqual(['__proto__', 'withProtoField']);
        expect(await Reflect.get(seen, '__proto__').findById(created.id)).toEqual(created);
      } finally {
        await data.close();
      }
    });

    test('findMany()/update()/delete(): a where filter on a field literally named "__proto__" matches exactly the intended row (B-03, D-02)', async () => {
      // A *resolved* `WhereClause` built with a plain `{}` would have `resolved['__proto__'] =
      // condition` silently reassign the object's prototype instead of creating an own property
      // (see query.ts's resolveWhere) - the filter condition would vanish entirely and every
      // operation below would silently match (and, for update/delete, mutate/remove) every row
      // instead of just the intended one.
      const data = new Data();
      data.register(makeConfig());
      try {
        const scope = data.scope('protoWhereScope', { database: 'main' });
        const model = scope.model('protoWhereItem', {
          fields: { ['__proto__']: 'string', name: 'string' },
        });
        const keep = await model.create({ ['__proto__']: 'keep', name: 'keep' });
        await model.create({ ['__proto__']: 'other', name: 'other' });

        const found = await model.findMany({ where: { ['__proto__']: 'keep' } });
        expect(found.length).toBe(1);
        expect(found[0].id).toBe(keep.id);

        const updated = await model.update(
          { where: { ['__proto__']: 'keep' } },
          { name: 'renamed' },
        );
        expect(updated.affected).toBe(1);
        expect(await model.count()).toBe(2);

        const removed = await model.delete({ where: { ['__proto__']: 'other' } });
        expect(removed).toBe(1);
        expect(await model.count()).toBe(1);
      } finally {
        await data.close();
      }
    });

    // -----------------------------------------------------------------------------------------
    // Data-level synchronous argument validation (B-02)
    // -----------------------------------------------------------------------------------------

    test('connect()/close(): reject a non-string or empty database name synchronously (B-02, D-02)', () => {
      const data = new Data();
      data.register(makeConfig());
      expect(() => data.connect(123)).toThrow(TypeError);
      expect(() => data.close(123)).toThrow(TypeError);
      // Empty string is a distinct edge case from "wrong type" - `!name` guards must reject it too.
      expect(() => data.connect('')).toThrow(TypeError);
      expect(() => data.close('')).toThrow(TypeError);
    });

    test('db(): raw.sql/raw.run/transaction reject bad arguments synchronously, before ever awaiting the dialect (B-02)', async () => {
      const data = new Data();
      data.register(makeConfig());
      await data.connect();
      try {
        const db = data.db('main');
        // The statement text is never executed here (the `params` check rejects first), so it is
        // deliberately a neutral placeholder rather than any dialect's syntax (D-01).
        expect(() => db.raw.sql(123)).toThrow(TypeError);
        expect(() => db.raw.sql('any statement', 'not-an-array')).toThrow(TypeError);
        expect(() => db.raw.run(123)).toThrow(TypeError);
        expect(() => db.raw.run('any statement', 'not-an-array')).toThrow(TypeError);
        expect(() => db.transaction(null)).toThrow(TypeError);
        expect(() => db.transaction('nope')).toThrow(TypeError);
      } finally {
        await data.close();
      }
    });

    // -----------------------------------------------------------------------------------------
    // lazy-connect concurrency (C-01)
    // -----------------------------------------------------------------------------------------

    test('concurrent first use (Model + raw channel) share a single connection, not one each (C-01)', async () => {
      const data = new Data();
      data.register(makeConfig());
      const scope = data.scope('demo', { database: 'main' });
      const model = scope.model('item', { fields: BASE_FIELDS });
      try {
        // Neither has connected yet - both race to be the first to lazily connect. The raw
        // channel's trigger is `db().transaction()` (a no-op callback) rather than `raw.sql()`:
        // `transaction()` is declared on the dialect-agnostic `Db` interface every dialect must
        // implement, whereas a SQL-shaped `raw.sql()` call is not guaranteed to exist for every
        // future dialect (mongo's raw handle is collection/aggregate-shaped, not SQL-shaped) -
        // this keeps the probe meaningful without embedding dialect-specific syntax (D-01).
        await Promise.all([
          model.create(sample({ name: 'a' })),
          data.db('main').transaction(async () => {}),
        ]);
        // If two separate connections had been created, the row created via `model` would be
        // invisible to a later read through the *other* connection (for `:memory:` specifically,
        // this manifests as "no such table" through `data.db()` even though `model.create()` had
        // just "succeeded").
        expect(await model.count()).toBe(1);
      } finally {
        await data.close();
      }
    });

    test('close(): concurrent close() calls resolve to one consistent outcome, and the database is genuinely closed (D-02)', async () => {
      const data = new Data();
      data.register(makeConfig());
      const scope = data.scope('demo', { database: 'main' });
      const model = scope.model('item', { fields: BASE_FIELDS });
      await model.create(sample({ name: 'a' }));

      // Real concurrency, not just interleaved scheduling: every call starts before any of them
      // has resolved, racing each other for the single-flight `closing` promise in Data.ts.
      const results = await Promise.allSettled([data.close(), data.close(), data.close()]);
      expect(results.every((result) => result.status === 'fulfilled')).toBe(true);

      // The close must be real, not a no-op that only *looks* successful: the database is
      // genuinely unusable afterward, and closing again stays idempotent.
      await expect(model.findById('x')).rejects.toMatchObject({ code: 'not_connected' });
      await expect(data.close()).resolves.toBeDefined();
    });

    test('connect()/close() interleaved with concurrent first use resolve to one consistent outcome (C-01, D-02)', async () => {
      const data = new Data();
      data.register(makeConfig());
      const scope = data.scope('demo', { database: 'main' });
      const model = scope.model('item', { fields: BASE_FIELDS });
      const results = await Promise.allSettled([
        data.connect('main'),
        model.create(sample({ name: 'a' })),
        data.connect(),
      ]);
      // Whatever happened, it must be self-consistent: either everything saw the same single
      // connection (create succeeded, count reflects it) - a torn state (create "succeeded" but
      // is invisible elsewhere) would mean two connections were created.
      const createOutcome = results[1];
      if (createOutcome.status === 'fulfilled') {
        expect(await model.count()).toBe(1);
      }
      await data.close();
    });

    // -----------------------------------------------------------------------------------------
    // native/raw fixtures (D-01): channel 2, storage introspection, drift, corruption, CHECK -
    // all inherently dialect-specific. Skipped entirely for a dialect that supplies none.
    // -----------------------------------------------------------------------------------------

    describe(
      nativeFixtures ? 'native fixtures' : 'native fixtures (skipped - none supplied)',
      () => {
        test.skipIf(!nativeFixtures)('db().raw.sql/run use value-bound parameters', async () => {
          const data = new Data();
          data.register(makeConfig());
          try {
            const db = data.db('main');
            await nativeFixtures.createKeyValueContainer(db.raw);
            await nativeFixtures.insertKeyValueRow(db.raw, 'a');
            expect(await nativeFixtures.readKeyValueIds(db.raw)).toEqual(['a']);
          } finally {
            await data.close();
          }
        });

        test.skipIf(!nativeFixtures)(
          'db().transaction() commits on success and rolls back on throw',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            try {
              const db = data.db('main');
              await nativeFixtures.createKeyValueContainer(db.raw);

              await db.transaction(async (tx) => {
                await nativeFixtures.insertKeyValueRow(tx, 'a');
              });
              expect(await nativeFixtures.readKeyValueIds(db.raw)).toEqual(['a']);

              await expect(
                db.transaction(async (tx) => {
                  await nativeFixtures.insertKeyValueRow(tx, 'b');
                  throw new Error('boom');
                }),
              ).rejects.toThrow('boom');
              expect(await nativeFixtures.readKeyValueIds(db.raw)).toEqual(['a']);
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)('db().transaction() rejects nesting', async () => {
          const data = new Data();
          data.register(makeConfig());
          try {
            const db = data.db('main');
            await expect(
              db.transaction(async () => {
                await db.transaction(async () => {});
              }),
            ).rejects.toBeInstanceOf(Error);
          } finally {
            await data.close();
          }
        });

        test.skipIf(!nativeFixtures)(
          'transaction(): the outer handle is rejected while a transaction is in progress (C-01)',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            try {
              const db = data.db('main');
              await nativeFixtures.createKeyValueContainer(db.raw);

              let releaseGate;
              const gate = new Promise((resolve) => {
                releaseGate = resolve;
              });
              const txPromise = db.transaction(async (tx) => {
                await nativeFixtures.insertKeyValueRow(tx, 'a');
                await gate;
              });
              await tick();
              await tick();

              await expect(nativeFixtures.insertKeyValueRow(db.raw, 'b')).rejects.toBeInstanceOf(
                Error,
              );

              releaseGate();
              await txPromise;
              expect(await nativeFixtures.readKeyValueIds(db.raw)).toEqual(['a']);
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          "transaction(): a model's first use (ensureModel) is rejected while a transaction is in progress, and close() is too - both recover once it settles (C-01, C-02, D-02)",
          async () => {
            const data = new Data();
            data.register(makeConfig());
            await data.connect();
            const scope = data.scope('demo', { database: 'main' });
            const db = data.db('main');
            await nativeFixtures.createKeyValueContainer(db.raw);

            let releaseGate;
            const gate = new Promise((resolve) => {
              releaseGate = resolve;
            });
            const txPromise = db.transaction(async (tx) => {
              await nativeFixtures.insertKeyValueRow(tx, 'a');
              await gate;
            });
            await tick();
            await tick();

            const freshModel = scope.model('freshDuringTx', { fields: { name: 'string' } });
            await expect(freshModel.create({ name: 'x' })).rejects.toBeInstanceOf(Error);
            await expect(data.close()).rejects.toBeInstanceOf(Error);

            releaseGate();
            await txPromise;

            // Recovery (D-02): the same model's ensureModel() must not be permanently poisoned by
            // a rejection that happened while a transaction merely guarded the connection - once
            // the transaction settles, its next use succeeds for real (C-01's "single-flight, but
            // only for success" guard).
            const created = await freshModel.create({ name: 'x' });
            expect(created.name).toBe('x');

            // Recovery (D-02): close() rejected only because the transaction guard was in the way
            // - not because the entry is now permanently stuck - and this retry is a *genuine*
            // close, not the earlier rejected attempt's stale success (C-02).
            await data.close();
            await expect(freshModel.create({ name: 'y' })).rejects.toMatchObject({
              code: 'not_connected',
            });
          },
        );

        test.skipIf(!nativeFixtures)(
          'transaction(): a tx handle stops working the instant its own transaction settles, even during a later transaction (C-02)',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            try {
              const db = data.db('main');
              await nativeFixtures.createKeyValueContainer(db.raw);

              let staleTx;
              await db.transaction(async (tx) => {
                staleTx = tx;
                await nativeFixtures.insertKeyValueRow(tx, 'a');
              });
              await expect(
                nativeFixtures.insertKeyValueRow(staleTx, 'stale'),
              ).rejects.toBeInstanceOf(Error);

              // The stale handle must not interfere with a brand new, unrelated transaction either.
              await db.transaction(async (tx) => {
                await nativeFixtures.insertKeyValueRow(tx, 'b');
              });
              expect(await nativeFixtures.readKeyValueIds(db.raw)).toEqual(['a', 'b']);
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'transaction(): a tx handle is stale after rollback too, and the rollback is real (D-02)',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            try {
              const db = data.db('main');
              await nativeFixtures.createKeyValueContainer(db.raw);

              let staleTx;
              await expect(
                db.transaction(async (tx) => {
                  staleTx = tx;
                  await nativeFixtures.insertKeyValueRow(tx, 'rolled-back');
                  throw new Error('force rollback');
                }),
              ).rejects.toThrow('force rollback');

              // The rollback actually undid the insert - not just "the callback threw".
              expect(await nativeFixtures.readKeyValueIds(db.raw)).toEqual([]);
              // The handle from the rolled-back transaction is just as stale as a committed one's.
              await expect(
                nativeFixtures.insertKeyValueRow(staleTx, 'stale'),
              ).rejects.toBeInstanceOf(Error);
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'transaction(): a raw BEGIN issued outside transaction() makes the next transaction() fail without poisoning the connection (C-03, D-02)',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            try {
              const db = data.db('main');
              await nativeFixtures.createKeyValueContainer(db.raw);

              // Opens a transaction the module's own `activeTx` token has no idea about.
              await nativeFixtures.beginRawTransaction(db.raw);
              await expect(
                db.transaction(async (tx) => {
                  await nativeFixtures.insertKeyValueRow(tx, 'never');
                }),
              ).rejects.toBeInstanceOf(Error);

              // Recovery: a failed BEGIN must not leave `activeTx` stuck "active" forever (it
              // never got the chance to be installed) - closing out the stray raw transaction
              // leaves the connection fully usable again.
              await nativeFixtures.rollbackRawTransaction(db.raw);
              await db.transaction(async (tx) => {
                await nativeFixtures.insertKeyValueRow(tx, 'a');
              });
              expect(await nativeFixtures.readKeyValueIds(db.raw)).toEqual(['a']);
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'db().raw: a JSON/array column comes back as undecoded storage, never auto-parsed (D-02)',
          async () => {
            const { data, model } = await setup();
            try {
              const created = await model.create(sample({ meta: { nested: true }, tags: ['x'] }));
              const row = await nativeFixtures.readRawColumns(
                data.db('main').raw,
                'demo_item',
                created.id,
                ['meta', 'tags'],
              );
              // Channel 2 is explicitly "raw" (README: "results keep the driver's raw types") -
              // json/array fields are only ever parsed by channel 1 (`Model.findById()` etc). The
              // *storage encoding* of a json/array column is the dialect's own business (a text
              // payload in sqlite, a native document elsewhere), so the cross-dialect assertion is
              // "channel 2 hands back storage as-is, undecoded" - the fixture reports which form
              // that is, and an encoding-specific assertion lives in that dialect's own file.
              expect(row.meta).not.toEqual({ nested: true });
              expect(row.tags).not.toEqual(['x']);
              expect(nativeFixtures.decodeRawJson(row.meta)).toEqual({ nested: true });
              expect(nativeFixtures.decodeRawJson(row.tags)).toEqual(['x']);
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'reading corrupted JSON (written through the raw channel) surfaces DataError("invalid_data") (C-05)',
          async () => {
            const { data, model } = await setup();
            try {
              const created = await model.create(sample());
              await nativeFixtures.corruptColumn(
                data.db('main').raw,
                'demo_item',
                created.id,
                'meta',
                '{not valid json',
              );
              await expect(model.findById(created.id)).rejects.toMatchObject({
                code: 'invalid_data',
              });
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'reading a value with the wrong runtime type surfaces DataError("invalid_data") (B-06 decoder, C-03)',
          async () => {
            const { data, model } = await setup();
            try {
              const created = await model.create(sample());
              await nativeFixtures.corruptColumn(
                data.db('main').raw,
                'demo_item',
                created.id,
                'age',
                'not-a-number',
              );
              await expect(model.findById(created.id)).rejects.toMatchObject({
                code: 'invalid_data',
              });
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'reading a raw-corrupted boolean value (not 0/1/true/false) surfaces DataError("invalid_data") (C-03)',
          async () => {
            const { data, model } = await setup();
            try {
              const created = await model.create(sample());
              for (const badValue of [2, -1, 0.5, 'oops']) {
                await nativeFixtures.corruptColumn(
                  data.db('main').raw,
                  'demo_item',
                  created.id,
                  'active',
                  badValue,
                );
                await expect(model.findById(created.id)).rejects.toMatchObject({
                  code: 'invalid_data',
                });
              }
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'reading a raw-corrupted Infinity number surfaces DataError("invalid_data") (C-03)',
          async () => {
            const { data, model } = await setup();
            try {
              const created = await model.create(sample());
              await nativeFixtures.corruptColumn(
                data.db('main').raw,
                'demo_item',
                created.id,
                'age',
                Number.POSITIVE_INFINITY,
              );
              await expect(model.findById(created.id)).rejects.toMatchObject({
                code: 'invalid_data',
              });
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'reading via the `has` filter on a corrupted array/json column surfaces DataError("invalid_data"), not a raw error (C-03)',
          async () => {
            const { data, model } = await setup();
            try {
              const created = await model.create(sample());
              await nativeFixtures.corruptColumn(
                data.db('main').raw,
                'demo_item',
                created.id,
                'tags',
                '{not valid json',
              );
              await expect(model.findMany({ where: { tags: { has: 'x' } } })).rejects.toMatchObject(
                { code: 'invalid_data' },
              );
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'constraint mapping: a non-unique constraint (CHECK) is not mislabeled unique_violation (C-04)',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            await data.connect();
            try {
              await nativeFixtures.createContainerWithNativeConstraint(
                data.db('main').raw,
                'demo_item',
              );
              const scope = data.scope('demo', { database: 'main' });
              const model = scope.model('item', { fields: BASE_FIELDS });

              try {
                await model.create(sample({ age: -1 }));
                throw new Error('expected create() to throw');
              } catch (error) {
                expect(error).not.toBeInstanceOf(DataError);
                expect(String(error.message)).toMatch(/CHECK/i);
              }
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'schema drift: a stored table missing a declared column throws schema_drift',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            await data.connect();
            try {
              await nativeFixtures.createBareContainer(data.db('main').raw, 'demo_item');
              const scope = data.scope('demo', { database: 'main' });
              const model = scope.model('item', { fields: BASE_FIELDS });
              await expect(model.findById('x')).rejects.toMatchObject({ code: 'schema_drift' });
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'schema drift: a stored table with extra columns only warns',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            await data.connect();
            try {
              await nativeFixtures.createContainerWithExtraColumn(data.db('main').raw, 'demo_item');
              const scope = data.scope('demo', { database: 'main' });
              const model = scope.model('item', { fields: BASE_FIELDS });
              const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
              try {
                await expect(model.findById('x')).resolves.toBeNull();
                expect(warnSpy).toHaveBeenCalledTimes(1);
                expect(warnSpy.mock.calls[0][0]).toContain('legacyField');
              } finally {
                warnSpy.mockRestore();
              }
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'drift then repair then re-declare: the unique index is not left bogus/dead (C-03)',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            await data.connect();
            try {
              const db = data.db('main');
              await nativeFixtures.createBareContainer(db.raw, 'demo_item');
              const scope1 = data.scope('demo', { database: 'main' });
              const model1 = scope1.model('item', {
                fields: BASE_FIELDS,
                indexes: [{ fields: ['name'], unique: true }],
              });
              await expect(model1.findById('x')).rejects.toMatchObject({ code: 'schema_drift' });

              await nativeFixtures.repairContainer(db.raw, 'demo_item');

              // A fresh Model instance simulates "restart" (ensureModel's memoized state lives on
              // the Model instance) - a different scope + bare model name (Data's registry keys
              // context.data by bare name across every scope), explicitly pointed at the same
              // physical table via `table` override.
              const scope2 = data.scope('demo2', { database: 'main' });
              const model2 = scope2.model('item2', {
                fields: BASE_FIELDS,
                indexes: [{ fields: ['name'], unique: true }],
                table: 'demo_item',
              });

              await model2.create(sample({ name: 'dup' }));
              await expect(model2.create(sample({ name: 'dup' }))).rejects.toMatchObject({
                code: 'unique_violation',
              });
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'model(): collection is accepted (not silently dropped) even though sqlite ignores it, and the row lands at the table override (B-04, D-01)',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            await data.connect();
            try {
              const scope = data.scope('s2', { database: 'main' });
              const model = scope.model('custom', {
                fields: { name: 'string' },
                table: 'legacy_table',
                collection: 'legacy_collection',
              });
              const row = await model.create({ name: 'x' });
              expect(await model.findById(row.id)).toEqual(row);
              expect(
                await nativeFixtures.countRowsInTable(data.db('main').raw, 'legacy_table'),
              ).toBe(1);
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures)(
          'model(): table override changes the physical table name (D-01)',
          async () => {
            const data = new Data();
            data.register(makeConfig());
            await data.connect();
            try {
              const scope = data.scope('s', { database: 'main' });
              const model = scope.model('custom', {
                fields: { name: 'string' },
                table: 'legacy_only',
              });
              await model.create({ name: 'x' });
              expect(
                await nativeFixtures.countRowsInTable(data.db('main').raw, 'legacy_only'),
              ).toBe(1);
            } finally {
              await data.close();
            }
          },
        );

        test.skipIf(!nativeFixtures?.openSharedStorage)(
          'updateById(): a genuine second connection to the same storage gets conflict/not_found, never misclassified (D-02)',
          async () => {
            const shared = nativeFixtures.openSharedStorage();
            const dataA = new Data();
            const dataB = new Data();
            dataA.register(shared.configA);
            dataB.register(shared.configB);
            try {
              await dataA.connect();
              await dataB.connect();
              const modelA = dataA
                .scope('shared', { database: 'main' })
                .model('item', { fields: { name: 'string' } });
              const modelB = dataB
                .scope('shared', { database: 'main' })
                .model('item', { fields: { name: 'string' } });

              const row = await modelA.create({ name: 'a' });

              // conflict: the row still exists, but B's revision is stale.
              await expect(
                modelB.updateById(row.id, { name: 'b' }, { revision: row.revision + 1 }),
              ).rejects.toMatchObject({ code: 'conflict' });

              // not_found: after A deletes the row, the same stale-revision update from B must
              // report not_found, not a leftover conflict.
              await modelA.deleteById(row.id);
              await expect(
                modelB.updateById(row.id, { name: 'c' }, { revision: row.revision }),
              ).rejects.toMatchObject({ code: 'not_found' });
            } finally {
              await dataA.close();
              await dataB.close();
              shared.cleanup();
            }
          },
        );
      },
    );

    test('close() makes every subsequent operation throw not_connected, and is idempotent', async () => {
      const { data, model } = await setup();
      await data.close();
      await expect(model.findById('x')).rejects.toMatchObject({ code: 'not_connected' });
      // Dialect-agnostic trigger (D-01): `transaction()` is on the `Db` interface every dialect
      // implements, unlike a SQL-shaped `raw.sql()` call.
      await expect(data.db('main').transaction(async () => {})).rejects.toMatchObject({
        code: 'not_connected',
      });
      await expect(data.close()).resolves.toBeDefined(); // idempotent, does not throw
    });

    test('close(name): closes only the targeted database, leaving others connected (D-02)', async () => {
      const data = new Data();
      data.register('a', makeConfig());
      data.register('b', makeConfig());
      await data.connect();
      const scopeB = data.scope('s', { database: 'b' });
      const modelB = scopeB.model('item', { fields: { name: 'string' } });
      await modelB.create({ name: 'x' });

      await data.close('a');
      await expect(data.connect('a')).rejects.toMatchObject({ code: 'not_connected' });
      // 'b' is untouched - still usable after 'a' was closed.
      expect(await modelB.count()).toBe(1);
      await data.close('b');
    });

    test('closeAll(): closes every registered database (D-01)', async () => {
      const data = new Data();
      data.register('a', makeConfig());
      data.register('b', makeConfig());
      await data.connect();
      await data.closeAll();
      await expect(data.connect('a')).rejects.toMatchObject({ code: 'not_connected' });
      await expect(data.connect('b')).rejects.toMatchObject({ code: 'not_connected' });
    });

    // -----------------------------------------------------------------------------------------
    // register/scope/model argument validation + lifecycle (D-01/D-02 traceability)
    // -----------------------------------------------------------------------------------------

    test('register(): validates config shape and rejects duplicate names', () => {
      const data = new Data();
      expect(() => data.register('not-an-object')).toThrow(TypeError);
      expect(() => data.register({ dialect: 'sqlite', file: 123 })).toThrow(TypeError);
      expect(() => data.register({ dialect: 'nope' })).toThrow(TypeError);
      data.register(makeConfig());
      expect(() => data.register(makeConfig())).toThrow(Error);
    });

    test('register(): default name is "main"; register(name, config) registers independently (D-01)', () => {
      const data = new Data();
      data.register(makeConfig()); // no name arg -> 'main'
      data.register('secondary', makeConfig());
      expect(() => data.scope('s', { database: 'main' })).not.toThrow();
      expect(() => data.scope('s2', { database: 'secondary' })).not.toThrow();
      expect(() => data.scope('s3', { database: 'unregistered' })).toThrow(TypeError);
    });

    // sqlite's ":memory:"-default-when-omitted semantics moved to dialect.test.js (D-01): it is
    // sqlite-specific storage-config behavior, not a cross-dialect channel-1/lifecycle contract -
    // a `dialectName !== 'sqlite'` branch inside this shared suite would otherwise be the one
    // dialect-coupled conditional left in an "unconditional" test group.

    test('connect(): targeted and global forms are both idempotent (D-01)', async () => {
      const data = new Data();
      data.register('a', makeConfig());
      data.register('b', makeConfig());
      try {
        await data.connect('a');
        await data.connect('a'); // idempotent, targeted
        await data.connect(); // connects everything, including already-connected 'a'
        await data.connect(); // idempotent, global
      } finally {
        await data.close();
      }
    });

    test('connect(): an unregistered database name surfaces not_connected (D-01)', async () => {
      const data = new Data();
      await expect(data.connect('nope')).rejects.toMatchObject({ code: 'not_connected' });
    });

    // "postgres/mongo are pure declarations" moved to tests/modules/data/declaration.test.js
    // (D-01): it runs once (registering fresh 'pg'/'mg' names, unrelated to `dialectName`), not
    // once per dialect - looping it through every `runDialectSuite()` call would permanently
    // assert postgres/mongo as unsupported, which becomes false the moment their Phase 2 Dialect
    // implementations land.

    test('scope(): validates name/database and requires a registered database', () => {
      const data = new Data();
      data.register(makeConfig());
      expect(() => data.scope('')).toThrow(TypeError);
      expect(() => data.scope('s', { database: 'unregistered' })).toThrow(TypeError);
      expect(() => data.scope('s')).not.toThrow();
    });

    test('model(): rejects reserved field names and invalid field types', () => {
      const data = new Data();
      data.register(makeConfig());
      const scope = data.scope('s');
      expect(() => scope.model('m', { fields: { id: 'string' } })).toThrow(TypeError);
      expect(() => scope.model('m', { fields: { revision: 'number' } })).toThrow(TypeError);
      expect(() => scope.model('m', { fields: { x: 'weird-type' } })).toThrow(TypeError);
      expect(() => scope.model('m', { fields: { x: ['number'] } })).toThrow(TypeError);
      expect(() => scope.model('ok', { fields: { name: 'string' } })).not.toThrow();
      expect(() => scope.model('ok', { fields: { name: 'string' } })).toThrow(Error);
    });

    test('model(): field names must be safe SQL identifiers (B-01)', () => {
      const data = new Data();
      data.register(makeConfig());
      const scope = data.scope('s');
      expect(() =>
        scope.model('inject1', { fields: { 'x" TEXT); DROP TABLE t; --': 'string' } }),
      ).toThrow(TypeError);
      expect(() => scope.model('inject2', { fields: { 'bad name': 'string' } })).toThrow(TypeError);
      expect(() => scope.model('inject3', { fields: { 'bad-name': 'string' } })).toThrow(TypeError);
      expect(() => scope.model('inject4', { fields: { 'bad.name': 'string' } })).toThrow(TypeError);
      // Confirm no side effects: no stray table exists from the rejected declarations.
      expect(() => scope.model('injected', { fields: { z: 'string' } })).not.toThrow();
    });

    test('model(): indexes must reference declared fields', () => {
      const data = new Data();
      data.register(makeConfig());
      const scope = data.scope('s');
      expect(() =>
        scope.model('m', { fields: { name: 'string' }, indexes: [{ fields: ['bogus'] }] }),
      ).toThrow(TypeError);
    });

    test('model(): collection is accepted (not silently dropped) even though sqlite ignores it (B-04)', () => {
      const data = new Data();
      data.register(makeConfig());
      expect(() =>
        data.scope('s').model('bad', { fields: { name: 'string' }, collection: '' }),
      ).toThrow(TypeError);
      expect(() =>
        data.scope('s2').model('custom', {
          fields: { name: 'string' },
          table: 'legacy_table',
          collection: 'legacy_collection',
        }),
      ).not.toThrow();
    });

    // The physical-storage side of `table`/`collection` override (does the row actually land at
    // the overridden name?) needs native/raw introspection to verify (D-01) - see the
    // "native fixtures" group's own copies of these two tests below, gated on `nativeFixtures`.

    test('id()/now() are injectable at the scope level, not just per-model', async () => {
      const scopeId = makeSequentialId('scope');
      const scopeClock = makeClock(1_600_000_000_000);
      const data = new Data();
      data.register(makeConfig());
      try {
        const scope = data.scope('s', { database: 'main', id: scopeId, now: scopeClock });
        const model = scope.model('m', { fields: { name: 'string' } }); // no per-model override
        const row = await model.create({ name: 'a' });
        expect(row.id).toBe('scope00000001');
        expect(row.createdAt).toBe(1_600_000_000_001);
      } finally {
        await data.close();
      }
    });

    test('id()/now() are injectable per model, overriding the scope-level default (D-01)', async () => {
      const scopeId = makeSequentialId('scope');
      const modelId = makeSequentialId('model');
      const data = new Data();
      data.register(makeConfig());
      try {
        const scope = data.scope('s', { database: 'main', id: scopeId });
        const model = scope.model('m', { fields: { name: 'string' }, id: modelId });
        const row = await model.create({ name: 'a' });
        expect(row.id).toBe('model00000001');
      } finally {
        await data.close();
      }
    });

    // -----------------------------------------------------------------------------------------
    // DataError itself
    // -----------------------------------------------------------------------------------------

    test('DataError.code is non-writable at runtime, not just readonly at the type level (A-01)', () => {
      const error = new DataError('conflict', 'x');
      expect(error.code).toBe('conflict');
      expect(() => {
        error.code = 'not_found';
      }).toThrow(TypeError);
      expect(error.code).toBe('conflict');
    });

    // -----------------------------------------------------------------------------------------
    // context() request-time injection
    // -----------------------------------------------------------------------------------------

    test('context(): Step provides context.data as a genuinely read-only view, and cannot be mounted twice', async () => {
      const { data, model } = await setup();
      try {
        const created = await model.create(sample());
        const step = data.context();
        expect(typeof step).toBe('function');

        let seen;
        await runSteps(
          [
            step,
            function capture(context) {
              seen = context.data;
              return context.steps.next();
            },
          ],
          createContext(new Request('http://local.test/')),
        );

        expect(Object.keys(seen)).toEqual(['item']);
        expect(await seen.item.findById(created.id)).toEqual(created);
        // The five read methods only - create/update/delete must not exist at runtime, not just
        // be hidden from the type checker (see Model.ts's `readOnly()`).
        expect(seen.item.create).toBeUndefined();
        expect(seen.item.update).toBeUndefined();
        expect(seen.item.updateById).toBeUndefined();
        expect(seen.item.delete).toBeUndefined();
        expect(seen.item.deleteById).toBeUndefined();
        expect(seen.item.createMany).toBeUndefined();

        expect(() => data.context()).toThrow(Error);
      } finally {
        await data.close();
      }
    });
  });
}

export { BASE_FIELDS, makeClock, runDialectSuite };
