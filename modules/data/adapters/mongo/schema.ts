// MongoDB schema verification (design decision D-2 in the task brief). MongoDB has no column
// catalog to inspect the way the PostgreSQL adapter queries `information_schema` - there is no
// live "declared shape" to compare a model definition against. This adapter instead keeps a
// self-described snapshot of the last-accepted declaration in one metadata collection
// (`__data_schema`, one document per model `storage` name) and compares every later `prepare()`
// call's normalized declaration against it byte-for-byte; a mismatch is `schema_drift`, and neither
// path ever repairs or migrates existing data or indexes.
//
// That metadata comparison alone would be self-referential - a corrupted or hand-edited metadata
// document could claim any shape it likes with nothing to check it against. Declared *indexes* are
// therefore also verified against MongoDB's own live `listIndexes()` catalog on every `prepare()`
// (see `indexProblems()`), the same way the PostgreSQL adapter cross-checks `pg_index`/
// `information_schema` instead of trusting a self-report: dropping or altering a real index without
// touching the metadata document still fails schema verification. Declared *fields* have no such
// live counterpart on a schemaless store - that half of drift detection is unavoidably
// metadata-based, and is called out as a concern in this increment's report.
//
// A unique index on a nullable field keeps SQL's own null semantics (nullable columns are never
// unique-constrained on NULL - see sqlite/PostgreSQL, where a UNIQUE constraint permits any number
// of NULL rows): it is created as a partial index whose `partialFilterExpression` matches only
// documents where every nullable field in the index holds a real value of its declared BSON type,
// via `$type` (the operators partial filter expressions actually support do not include `$ne`/
// `$not` - see `partialFilterFor()`). `indexProblems()` recomputes that same expected filter from
// the live declaration (never from stored metadata) and rejects any live index whose
// `partialFilterExpression`, `sparse`, or `collation` does not match exactly - a full unique index,
// a sparse index, or one with a custom collation quietly substituted for the declared partial index
// is schema drift, not a silent pass.

import { DataError } from '../../errors.js';
import type { FieldMeta, NormalizedModelDefinition, SchemaReport } from '../../internal/ports.js';
import { columnName } from './codec.js';
import { mongoError } from './errors.js';

const SCHEMA_COLLECTION = '__data_schema';

interface StoredFieldMeta {
  readonly base: string;
  readonly nullable: boolean;
  readonly isArray: boolean;
}
interface StoredIndex {
  readonly fields: readonly string[];
  readonly unique: boolean;
}
interface StoredSchema {
  readonly _id: string;
  readonly fields: Readonly<Record<string, StoredFieldMeta>>;
  readonly indexes: readonly StoredIndex[];
}
interface MongoIndexInfo {
  readonly key: Readonly<Record<string, unknown>>;
  readonly unique?: boolean;
  readonly partialFilterExpression?: Readonly<Record<string, unknown>>;
  readonly sparse?: boolean;
  readonly collation?: Readonly<Record<string, unknown>>;
}
interface MongoIndexCursorLike {
  toArray(): Promise<MongoIndexInfo[]>;
}
interface CreateIndexOptions {
  readonly unique: boolean;
  readonly name: string;
  readonly partialFilterExpression?: Readonly<Record<string, unknown>>;
}
// Deliberately typed in terms of `Record<string, unknown>`, not `StoredSchema`, at the driver
// boundary: this is the same collection object adapters/mongo/read.ts and write.ts type against for
// the data collection, and a method signature has to be compatible with every caller that shares it
// (see open.ts, which builds one collection handle and hands it to all three). `readStoredSchema()`
// below narrows the untyped document actually read back into the shape this file wrote.
interface MongoSchemaCollectionLike {
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  insertOne(document: Record<string, unknown>): Promise<unknown>;
}
interface MongoDataCollectionLike {
  createIndex(spec: Record<string, 1>, options: CreateIndexOptions): Promise<string>;
  listIndexes(): MongoIndexCursorLike;
}
interface MongoSchemaDbLike {
  collection(name: string): MongoSchemaCollectionLike & MongoDataCollectionLike;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000
  );
}

/** Narrows a document read back from `__data_schema` into `StoredSchema`. The collection has
 *  exactly one writer - `ensure()` itself, via `toStoredFields()`/`toStoredIndexes()` below - so
 *  this is shape recovery of the adapter's own internal format, not external input; a malformed
 *  document (missing `fields`/`indexes`, wrong types) degrades to an empty stored schema instead of
 *  throwing, which `fieldProblems()`/`indexDeclarationProblems()` then correctly report as drift
 *  rather than crashing `prepare()` on a corrupted metadata document. */
function readStoredSchema(document: Record<string, unknown>): StoredSchema {
  const fields =
    typeof document.fields === 'object' && document.fields !== null
      ? (document.fields as Readonly<Record<string, StoredFieldMeta>>)
      : {};
  const indexes = Array.isArray(document.indexes)
    ? (document.indexes as readonly StoredIndex[])
    : [];
  return { _id: String(document._id), fields, indexes };
}

function toStoredFields(
  fields: Readonly<Record<string, FieldMeta>>,
): Readonly<Record<string, StoredFieldMeta>> {
  return Object.freeze(
    Object.fromEntries(
      Object.values(fields).map((field) => [
        field.name,
        Object.freeze({ base: field.base, nullable: field.nullable, isArray: field.isArray }),
      ]),
    ),
  );
}

function toStoredIndexes(indexes: NormalizedModelDefinition['indexes']): readonly StoredIndex[] {
  return Object.freeze(
    indexes.map((index) =>
      Object.freeze({ fields: [...index.fields], unique: index.unique === true }),
    ),
  );
}

function fieldProblems(
  declared: Readonly<Record<string, StoredFieldMeta>>,
  stored: Readonly<Record<string, StoredFieldMeta>>,
): string[] {
  const names = new Set([...Object.keys(declared), ...Object.keys(stored)]);
  return [...names].flatMap((name) => {
    const left = declared[name];
    const right = stored[name];
    if (!left) return [`stored field "${name}" is no longer declared`];
    if (!right) return [`declared field "${name}" is missing from stored schema metadata`];
    return left.base === right.base &&
      left.nullable === right.nullable &&
      left.isArray === right.isArray
      ? []
      : [`declared field "${name}" no longer matches stored schema metadata`];
  });
}

function indexKey(definition: NormalizedModelDefinition, fields: readonly string[]): string {
  return `${definition.storage}\0${fields.join('\0')}`;
}

function indexName(definition: NormalizedModelDefinition, fields: readonly string[]): string {
  // MongoDB caps index names at 127 bytes; a hash keeps every generated name well under that
  // regardless of how many fields a composite index declares (the PostgreSQL adapter's own
  // `indexName()` faces the same concern under PostgreSQL's 63-byte identifier cap).
  return `data_${Bun.hash(indexKey(definition, fields)).toString(16)}`;
}

function indexDeclarationProblems(
  declared: readonly StoredIndex[],
  stored: readonly StoredIndex[],
): string[] {
  if (declared.length !== stored.length)
    return ['declared indexes do not match stored schema metadata'];
  const mismatch = declared.some((index, position) => {
    const other = stored[position];
    return (
      !other ||
      index.unique !== other.unique ||
      index.fields.length !== other.fields.length ||
      index.fields.some((field, fieldIndex) => field !== other.fields[fieldIndex])
    );
  });
  return mismatch ? ['declared indexes do not match stored schema metadata'] : [];
}

// BSON type alias(es) a real (non-null, present) value of this field would have - what a partial
// unique index's `$type` filter needs to match to exclude both a missing key and a stored `null`.
// `json` may portably hold any JSON top-level shape, so every JSON-representable BSON type is
// listed; every other base type has exactly one.
function bsonTypeAliases(field: FieldMeta): readonly string[] {
  if (field.isArray) return ['array'];
  if (field.base === 'json') return ['object', 'array', 'string', 'number', 'bool'];
  if (field.base === 'boolean') return ['bool'];
  if (field.base === 'number') return ['number'];
  return ['string'];
}

/** The `partialFilterExpression` a *unique* index must carry once any of its fields is nullable, so
 *  that (matching sqlite/PostgreSQL) a nullable field is never unique-constrained on `null` itself.
 *  Partial filter expressions do not support `$ne`/`$not` (MongoDB rejects index creation with
 *  "Expression not supported in partial index"), so this uses `$type` instead of `$ne: null`.
 *  Returns `undefined` when no field in the index is nullable - the index stays a plain unique
 *  index, matching prior behavior exactly. */
function partialFilterFor(
  definition: NormalizedModelDefinition,
  fields: readonly string[],
): Readonly<Record<string, unknown>> | undefined {
  const clauses = fields
    .filter((name) => definition.fields[name]?.nullable)
    .map((name) => ({
      [columnName(name)]: { $type: bsonTypeAliases(definition.fields[name]) },
    }));
  if (clauses.length === 0) return undefined;
  return clauses.length === 1 ? clauses[0] : { $and: clauses };
}

/** Cross-checks declared indexes against MongoDB's own live `listIndexes()` catalog - the one part
 *  of schema verification that is not purely metadata self-report (see this file's header). Skips
 *  the driver round trip entirely when nothing is declared, since a model with no indexes may never
 *  have caused its data collection to exist yet (see `ensure()` below). */
async function indexProblems(
  collection: MongoDataCollectionLike,
  definition: NormalizedModelDefinition,
): Promise<string[]> {
  if (definition.indexes.length === 0) return [];
  const actual = await collection.listIndexes().toArray();
  return definition.indexes.flatMap((index) => {
    const columns = index.fields.map(columnName);
    const name = indexName(definition, index.fields);
    const present = actual.find((item) => {
      const keys = Object.keys(item.key);
      return (
        keys.length === columns.length && keys.every((key, position) => key === columns[position])
      );
    });
    if (!present) return [`missing index "${name}" on (${columns.join(', ')})`];
    const unique = index.unique === true;
    if ((present.unique === true) !== unique) {
      return [`incompatible uniqueness for index "${name}" on (${columns.join(', ')})`];
    }
    const expectedPartial = unique ? partialFilterFor(definition, index.fields) : undefined;
    if (JSON.stringify(present.partialFilterExpression) !== JSON.stringify(expectedPartial)) {
      return [`incompatible partial filter for index "${name}" on (${columns.join(', ')})`];
    }
    if (present.sparse === true) {
      return [`incompatible sparse flag for index "${name}" on (${columns.join(', ')})`];
    }
    if (present.collation !== undefined) {
      return [`incompatible collation for index "${name}" on (${columns.join(', ')})`];
    }
    return [];
  });
}

async function createDeclaredIndexes(
  collection: MongoDataCollectionLike,
  definition: NormalizedModelDefinition,
): Promise<void> {
  for (const index of definition.indexes) {
    const spec = Object.fromEntries(index.fields.map((field) => [columnName(field), 1 as const]));
    const unique = index.unique === true;
    const partialFilterExpression = unique ? partialFilterFor(definition, index.fields) : undefined;
    await collection.createIndex(spec, {
      unique,
      name: indexName(definition, index.fields),
      ...(partialFilterExpression ? { partialFilterExpression } : {}),
    });
  }
}

/** First-use path: creates the declared indexes *before* writing the metadata document, so a
 *  failure partway through (e.g. pre-existing duplicate data collides with a new unique index)
 *  leaves no metadata behind - the next `prepare()` call sees "no document" again and retries
 *  cleanly, instead of a permanently drifted half-state (metadata claims a shape the indexes never
 *  achieved). If a concurrent `prepare()` call already won the race to insert metadata first, its
 *  document is treated as authoritative and returned for the normal comparison in `ensure()` below,
 *  rather than surfacing a spurious `unique_violation` for two callers that declared the identical
 *  shape - two callers that raced with genuinely different declarations still fail as
 *  `schema_drift` once that comparison runs. */
async function establishSchema(
  schemaCollection: MongoSchemaCollectionLike,
  dataCollection: MongoDataCollectionLike,
  definition: NormalizedModelDefinition,
  declaredFields: Readonly<Record<string, StoredFieldMeta>>,
  declaredIndexes: readonly StoredIndex[],
): Promise<StoredSchema> {
  await createDeclaredIndexes(dataCollection, definition);
  try {
    await schemaCollection.insertOne({
      _id: definition.storage,
      fields: declaredFields,
      indexes: declaredIndexes,
    });
    return { _id: definition.storage, fields: declaredFields, indexes: declaredIndexes };
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const winner = await schemaCollection.findOne({ _id: definition.storage });
    if (!winner) throw error;
    return readStoredSchema(winner);
  }
}

async function ensure(
  db: MongoSchemaDbLike,
  definition: NormalizedModelDefinition,
): Promise<SchemaReport> {
  try {
    const schemaCollection = db.collection(SCHEMA_COLLECTION);
    const dataCollection = db.collection(definition.storage);
    const declaredFields = toStoredFields(definition.fields);
    const declaredIndexes = toStoredIndexes(definition.indexes);
    const document = await schemaCollection.findOne({ _id: definition.storage });
    const stored = document
      ? readStoredSchema(document)
      : await establishSchema(
          schemaCollection,
          dataCollection,
          definition,
          declaredFields,
          declaredIndexes,
        );
    const problems = [
      ...fieldProblems(declaredFields, stored.fields),
      ...indexDeclarationProblems(declaredIndexes, stored.indexes),
      ...(await indexProblems(dataCollection, definition)),
    ];
    if (problems.length) {
      throw new DataError('schema_drift', `MongoDB schema drift: ${problems.join('; ')}`);
    }
    return { ok: true, warnings: [] };
  } catch (error) {
    throw mongoError(error);
  }
}

export { ensure };
