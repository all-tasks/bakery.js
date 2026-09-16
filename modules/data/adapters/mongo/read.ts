// MongoDB ReadPort: compiles a portable `ResolvedQuery`/`WhereClause` (see internal/ports.ts) into
// native MongoDB filter/sort/skip/limit calls. Two things fall out of MongoDB's own semantics for
// free, unlike the SQL adapters:
// - `{ field: { $in: [] } }` already matches zero documents, so `in` needs no `FALSE` special case
//   (contrast the PostgreSQL adapter's own `condition()`).
// - BSON's default sort order places `null` below every other portable scalar, so a plain ascending
//   sort already puts nulls first and a descending sort already puts them last - no `NULLS FIRST/
//   LAST` equivalent is needed (contrast the PostgreSQL adapter's own `compileFind()`).

import type {
  FieldMeta,
  NormalizedModelDefinition,
  ReadPort,
  ResolvedQuery,
  WhereClause,
  WhereCondition,
} from '../../internal/ports.js';
import { columnName, decodeRow, encodeValue } from './codec.js';
import { mongoError } from './errors.js';

interface MongoCursorLike {
  sort(spec: Record<string, 1 | -1>): MongoCursorLike;
  skip(count: number): MongoCursorLike;
  limit(count: number): MongoCursorLike;
  toArray(): Promise<Record<string, unknown>[]>;
}
interface MongoCollectionLike {
  find(filter: Record<string, unknown>): MongoCursorLike;
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  findOne(
    filter: Record<string, unknown>,
    options?: { readonly projection: Record<string, 0 | 1> },
  ): Promise<Record<string, unknown> | null>;
}

// Escapes real regex metacharacters only - `%`/`_` (SQL `LIKE` wildcards) carry no special meaning
// in a real regular expression and are already literal here, unlike the SQL adapters' `ESCAPE`
// clauses which must neutralize them explicitly.
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function condition(column: string, meta: FieldMeta, item: WhereCondition): Record<string, unknown> {
  if (item.op === 'is_null') return { [column]: null };
  if (item.op === 'eq') return { [column]: encodeValue(meta, item.value) };
  if (item.op === 'in') {
    return { [column]: { $in: item.values.map((value) => encodeValue(meta, value)) } };
  }
  if (item.op === 'has') return { [column]: item.value };
  return { [column]: { $regex: `^${escapeRegExp(item.value)}`, $options: 'i' } };
}

function compileWhere(
  definition: NormalizedModelDefinition,
  where: WhereClause = [],
): Record<string, unknown> {
  const clauses = where.map((item) => {
    const field = definition.fields[item.field];
    if (!field) throw new TypeError(`unknown resolved query field "${item.field}"`);
    return condition(columnName(field.name), field, item);
  });
  if (clauses.length === 0) return {};
  if (clauses.length === 1) return clauses[0];
  return { $and: clauses };
}

function buildReadPort(
  collection: MongoCollectionLike,
  definition: NormalizedModelDefinition,
): ReadPort {
  return {
    async find(query: ResolvedQuery) {
      try {
        const filter = compileWhere(definition, query.where);
        let cursor = collection.find(filter);
        if (query.orderBy?.length) {
          const sort = Object.fromEntries(
            query.orderBy.map(({ field, direction }) => [
              columnName(field),
              direction === 'asc' ? (1 as const) : (-1 as const),
            ]),
          );
          cursor = cursor.sort(sort);
        }
        if (query.offset !== undefined) cursor = cursor.skip(query.offset);
        if (query.limit !== undefined) cursor = cursor.limit(query.limit);
        const documents = await cursor.toArray();
        return documents.map((document) => decodeRow(definition.fields, document));
      } catch (error) {
        throw mongoError(error);
      }
    },
    async count(where: WhereClause) {
      try {
        return await collection.countDocuments(compileWhere(definition, where));
      } catch (error) {
        throw mongoError(error);
      }
    },
    async exists(where: WhereClause) {
      try {
        const match = await collection.findOne(compileWhere(definition, where), {
          projection: { _id: 1 },
        });
        return match !== null;
      } catch (error) {
        throw mongoError(error);
      }
    },
  };
}

export type { MongoCollectionLike, MongoCursorLike };
export { buildReadPort, compileWhere };
