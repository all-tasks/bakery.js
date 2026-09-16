// Model definitions for the permission scope, plus the row shape each declaration produces.
//
// The declaration is the runtime contract: `storage`, `fields` and `indexes` are what the backend
// verifies on first use, and a row read back through it has exactly those fields. The `Row` types
// below are the compile-time name for that same contract - `#modules/data`'s barrel exports no
// `Model` type, and reaching into one of its files would bypass its published surface, so the
// instance shape is derived from `Data#model()` itself instead of imported.

import type Data from '#modules/data';

type DataModel = ReturnType<Data['model']>;

/** Recursive JSON value - the portable shape a `'json'` field stores. */
type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** A node in the API tree. `parentId` is the tree edge; `builtin` marks seeded rows whose API list
 *  is read-only. */
type NodeRow = {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly name: string;
  readonly parentId: string | null;
  readonly apis: readonly string[];
  readonly builtin: boolean | null;
};

/** A named bundle of node grants (and optional data conditions). */
type RoleRow = {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly name: string;
  readonly description: string | null;
  readonly builtin: boolean | null;
  readonly grants: readonly string[];
  readonly conditions: JsonValue;
};

/** A permission subject. The audited entity's revision is a real nullable column (P1-5) instead of
 *  an `internal:N` string smuggled into `via`; `via` records the genuine call origin (which public
 *  entry point produced the record), so the two facts can be queried independently. */
type UserRow = {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly userId: string;
  readonly name: string | null;
  readonly roles: readonly string[];
  readonly conditions: JsonValue;
};

/** One recorded mutation. `entityRevision` is named apart from `revision` because the row's own
 *  optimistic-lock counter owns that name - see README's capability gaps. */
type AuditRow = {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly at: number;
  readonly actor: JsonValue;
  readonly op: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly entityRevision: number | null;
  readonly via: string;
};

type StateRow = {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly name: string;
  readonly value: number;
};

type LockRow = {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly name: string;
  readonly expiresAt: number;
};

/** The declared model surface this module uses, named with the row shape of its declaration. */
interface PermissionModel<Row> {
  create(input: Record<string, unknown>): Promise<Row>;
  findById(id: string): Promise<Row | null>;
  findOne(query: unknown): Promise<Row | null>;
  findMany(query?: unknown): Promise<readonly Row[]>;
  count(query?: unknown): Promise<number>;
  exists(query?: unknown): Promise<boolean>;
  updateById(
    id: string,
    patch: Record<string, unknown>,
    options: { readonly revision: number },
  ): Promise<Row>;
  deleteById(id: string): Promise<boolean>;
}

/** Narrows one declaration to the row shape written next to it. This is permission's single trust
 *  boundary with data, and it is a *naming* step rather than a validation one: the declaration above
 *  is what the backend verified before the table existed, and a row only reaches this point through
 *  that declaration's own columns. */
function typedModel<Row>(model: DataModel): PermissionModel<Row> {
  return {
    create: async (input) => (await model.create(input)) as Row,
    findById: async (id) => (await model.findById(id)) as Row | null,
    findOne: async (query) => (await model.findOne(query)) as Row | null,
    findMany: async (query) => (await model.findMany(query)) as readonly Row[],
    count: (query) => model.count(query),
    exists: (query) => model.exists(query),
    updateById: async (id, patch, options) => (await model.updateById(id, patch, options)) as Row,
    deleteById: (id) => model.deleteById(id),
  };
}

/** Declares every permission model on `data`'s one backend resource. The storage names keep the
 *  `permission_` prefix the tables have always carried, so an already-provisioned database is
 *  verified - not re-created - on first use. */
export function createPermissionModels(data: Data) {
  const nodes = typedModel<NodeRow>(
    data.model('node', {
      storage: 'permission_node',
      fields: { name: 'string', parentId: 'string?', apis: ['string'], builtin: 'boolean?' },
      indexes: [{ fields: ['name'], unique: true }, { fields: ['parentId'] }],
    }),
  );
  const roles = typedModel<RoleRow>(
    data.model('role', {
      storage: 'permission_role',
      fields: {
        name: 'string',
        description: 'string?',
        builtin: 'boolean?',
        grants: ['string'],
        conditions: 'json?',
      },
      indexes: [{ fields: ['name'], unique: true }],
    }),
  );
  const users = typedModel<UserRow>(
    data.model('user', {
      storage: 'permission_user',
      fields: { userId: 'string', name: 'string?', roles: ['string'], conditions: 'json?' },
      indexes: [{ fields: ['userId'], unique: true }],
    }),
  );
  const audits = typedModel<AuditRow>(
    data.model('audit', {
      storage: 'permission_audit',
      fields: {
        at: 'number',
        actor: 'json',
        op: 'string',
        targetType: 'string',
        targetId: 'string',
        entityRevision: 'number?',
        via: 'string',
      },
      indexes: [{ fields: ['targetId'] }, { fields: ['at'] }],
    }),
  );
  const state = typedModel<StateRow>(
    data.model('state', {
      storage: 'permission_state',
      fields: { name: 'string', value: 'number' },
      indexes: [{ fields: ['name'], unique: true }],
    }),
  );
  const locks = typedModel<LockRow>(
    data.model('lock', {
      storage: 'permission_lock',
      fields: { name: 'string', expiresAt: 'number' },
      indexes: [{ fields: ['name'], unique: true }],
    }),
  );
  return { nodes, roles, users, audits, state, locks };
}

export type PermissionModels = ReturnType<typeof createPermissionModels>;
export type { AuditRow, JsonValue, LockRow, NodeRow, PermissionModel, RoleRow, StateRow, UserRow };
