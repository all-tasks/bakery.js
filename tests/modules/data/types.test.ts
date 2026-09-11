// Compile-time contract checks for modules/data's mapped types (README §5 "Type design"). These
// assertions run through `expectTypeOf<T>()`'s generic syntax, which plain JavaScript cannot
// parse - this is the one file in the suite that is `.test.ts` rather than `.test.js` (see
// docs.local/V0907-data-phase1-implementation-recap.md's decision log for why that deviates from
// the repo's usual `*.test.js` convention). `tsc --noEmit` is what actually enforces these; running
// them under `bun test` just makes a broken contract show up as a normal failing test too.

import { describe, expectTypeOf, test } from 'bun:test';
import type { Context } from '#lib/types';
import type {
  DatabaseConfig,
  DataError,
  DataErrorCode,
  Model,
  ModelDefInput,
  ModelFields,
  ModelRow,
  ReadOnlyModel,
  UpdateResult,
} from '#modules/data';

type ItemFields = {
  name: 'string';
  nickname: 'string?';
  age: 'number';
  active: 'boolean';
  tags: readonly ['string'];
  meta: 'json';
};

type ItemRow = ModelRow<ItemFields>;
type ItemModel = Model<ItemFields>;

describe('module "data" - type contract', () => {
  test('ModelRow<F>: auto fields are always present and precisely typed', () => {
    expectTypeOf<ItemRow['id']>().toEqualTypeOf<string>();
    expectTypeOf<ItemRow['revision']>().toEqualTypeOf<number>();
    expectTypeOf<ItemRow['createdAt']>().toEqualTypeOf<number>();
    expectTypeOf<ItemRow['updatedAt']>().toEqualTypeOf<number>();
  });

  test('ModelRow<F>: required declared fields keep their scalar type', () => {
    expectTypeOf<ItemRow['name']>().toEqualTypeOf<string>();
    expectTypeOf<ItemRow['age']>().toEqualTypeOf<number>();
    expectTypeOf<ItemRow['active']>().toEqualTypeOf<boolean>();
    expectTypeOf<ItemRow['tags']>().toEqualTypeOf<string[]>();
  });

  test('ModelRow<F>: a "string?" field is optional and nullable', () => {
    // Indexed access on an optional property folds in `| undefined` automatically - this is also
    // an implicit check that `name`/`age`/etc. above are NOT optional (their equality checks
    // would otherwise have failed the same way).
    expectTypeOf<ItemRow['nickname']>().toEqualTypeOf<string | null | undefined>();
  });

  test('ModelRow<F>: "json" fields are typed `unknown`, never `any`', () => {
    expectTypeOf<ItemRow['meta']>().toEqualTypeOf<unknown>();
  });

  test('create(): input type is exactly the declared fields (no auto fields)', () => {
    type CreateInput = Parameters<ItemModel['create']>[0];
    expectTypeOf<CreateInput>().toEqualTypeOf<ModelFields<ItemFields>>();
    expectTypeOf<CreateInput>().not.toHaveProperty('id');
    expectTypeOf<CreateInput>().not.toHaveProperty('revision');
    expectTypeOf<CreateInput>().not.toHaveProperty('createdAt');
    expectTypeOf<CreateInput>().not.toHaveProperty('updatedAt');
  });

  test('create()/update() return the precise ModelRow<F>, not a generic DialectRow', () => {
    expectTypeOf<Awaited<ReturnType<ItemModel['create']>>>().toEqualTypeOf<ItemRow>();
    expectTypeOf<Awaited<ReturnType<ItemModel['findById']>>>().toEqualTypeOf<ItemRow | null>();
  });

  test('UpdateResult<Row>: row is only present alongside affected, and optional', () => {
    expectTypeOf<UpdateResult<ItemRow>['affected']>().toEqualTypeOf<number>();
    expectTypeOf<UpdateResult<ItemRow>['row']>().toEqualTypeOf<ItemRow | undefined>();
  });

  test('readOnly(): the request-time view exposes only the five read methods', () => {
    type View = ReturnType<ItemModel['readOnly']>;
    expectTypeOf<View>().toHaveProperty('findById');
    expectTypeOf<View>().toHaveProperty('findOne');
    expectTypeOf<View>().toHaveProperty('findMany');
    expectTypeOf<View>().toHaveProperty('count');
    expectTypeOf<View>().toHaveProperty('exists');
    expectTypeOf<View>().not.toHaveProperty('create');
    expectTypeOf<View>().not.toHaveProperty('createMany');
    expectTypeOf<View>().not.toHaveProperty('update');
    expectTypeOf<View>().not.toHaveProperty('updateById');
    expectTypeOf<View>().not.toHaveProperty('delete');
    expectTypeOf<View>().not.toHaveProperty('deleteById');
    // Model<F> is structurally assignable to ReadOnlyModel<ModelRow<F>> - the type-level half of
    // the guarantee; `readOnly()` (see Model.ts) is what enforces it at runtime too.
    expectTypeOf<ItemModel>().toMatchTypeOf<ReadOnlyModel<ItemRow>>();
  });

  test('register(): config is a sqlite | postgres | mongo discriminated union', () => {
    expectTypeOf<DatabaseConfig>().toEqualTypeOf<
      | { readonly dialect: 'sqlite'; readonly file?: string; readonly options?: unknown }
      | { readonly dialect: 'postgres'; readonly url: string; readonly options?: unknown }
      | {
          readonly dialect: 'mongo';
          readonly url: string;
          readonly database: string;
          readonly options?: unknown;
        }
    >();
  });

  test('DataError.code is a closed union of the v1 error codes', () => {
    expectTypeOf<DataError['code']>().toEqualTypeOf<DataErrorCode>();
    expectTypeOf<DataErrorCode>().toEqualTypeOf<
      | 'unique_violation'
      | 'conflict'
      | 'not_found'
      | 'not_connected'
      | 'unsupported'
      | 'schema_drift'
      | 'invalid_data'
      | 'busy'
    >();
  });

  test('ModelDefInput: collection is a declared (not dropped) optional string (B-04)', () => {
    expectTypeOf<ModelDefInput<ItemFields>['collection']>().toEqualTypeOf<string | undefined>();
  });

  test('Context module augmentation: context.data is a readonly record of read-only views', () => {
    expectTypeOf<Context['data']>().toEqualTypeOf<
      Readonly<Record<string, ReadOnlyModel>> | undefined
    >();
  });
});
