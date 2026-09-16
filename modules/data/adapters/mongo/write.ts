// MongoDB WritePort. `updateById()` is the one method that matters most for D-4 (see the task's
// design decisions): a single `findOneAndUpdate` with `{ _id, revision }` in the filter and `$inc`
// in the update is one atomic server-side operation - MongoDB never runs the read and the write as
// two separate steps a concurrent writer could interleave with, so there is no read-then-write
// window to close here the way SQLite/PostgreSQL's transaction owners must (see the PostgreSQL
// adapter's own write.ts header). A losing concurrent caller's filter simply matches zero
// documents - not a driver error - which this function reports as `conflict` (or `not_found` when
// no `expectedRevision` was given at all), exactly like the SQL adapters' row-count check.

import { DataError } from '../../errors.js';
import type {
  NormalizedModelDefinition,
  PortableRow,
  UpdateCommand,
  UpdateOutcome,
  WritePort,
} from '../../internal/ports.js';
import { SYSTEM_FIELD_NAMES } from '../../types.js';
import { decodeRow, encodeValue } from './codec.js';
import { mongoError } from './errors.js';

interface MongoWriteCollectionLike {
  insertOne(document: Record<string, unknown>): Promise<unknown>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options: { readonly returnDocument: 'after' },
  ): Promise<Record<string, unknown> | null>;
  deleteOne(filter: Record<string, unknown>): Promise<{ readonly deletedCount: number }>;
}

function buildWritePort(
  collection: MongoWriteCollectionLike,
  definition: NormalizedModelDefinition,
): WritePort {
  return {
    async insert(row: PortableRow) {
      try {
        const document: Record<string, unknown> = {};
        for (const field of Object.values(definition.fields)) {
          if (field.name === 'id') continue;
          document[field.name] = encodeValue(field, row[field.name]);
        }
        document._id = row.id;
        await collection.insertOne(document);
        return decodeRow(definition.fields, document);
      } catch (error) {
        throw mongoError(error);
      }
    },
    async updateById(command: UpdateCommand): Promise<UpdateOutcome> {
      try {
        const entries = Object.entries(command.changes);
        for (const [name] of entries) {
          if (
            !Object.hasOwn(definition.fields, name) ||
            (SYSTEM_FIELD_NAMES as readonly string[]).includes(name)
          ) {
            throw new DataError('invalid_data', `invalid update field "${name}"`);
          }
        }
        const set: Record<string, unknown> = { updatedAt: command.updatedAt };
        for (const [name, value] of entries)
          set[name] = encodeValue(definition.fields[name], value);
        const filter: Record<string, unknown> = { _id: command.id };
        if (command.expectedRevision !== undefined) filter.revision = command.expectedRevision;
        const document = await collection.findOneAndUpdate(
          filter,
          { $set: set, $inc: { revision: 1 } },
          { returnDocument: 'after' },
        );
        if (document) return { kind: 'updated', row: decodeRow(definition.fields, document) };
        return command.expectedRevision === undefined
          ? { kind: 'not_found' }
          : { kind: 'conflict' };
      } catch (error) {
        throw mongoError(error);
      }
    },
    async removeById(id: string) {
      try {
        return (await collection.deleteOne({ _id: id })).deletedCount > 0;
      } catch (error) {
        throw mongoError(error);
      }
    },
  };
}

export type { MongoWriteCollectionLike };
export { buildWritePort };
