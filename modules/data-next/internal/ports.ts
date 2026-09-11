// Internal ModelStore seam types (see docs.local/agent-session-data-architecture/
// internal-architecture-draft.md, §Internal Interfaces). Deliberately not part of the public
// barrel (`index.ts`): these are payload shapes exchanged between `Model` and an adapter's
// `ModelStore`, not anything an application ever constructs or reads directly. Keeping them out of
// `types.ts`'s exports (and out of `../types.js`) prevents the public declaration contract and this
// internal normalized/port contract from silently drifting into each other over time.

import type { IndexDefinition, ScalarBaseType } from '../types.js';

// ---------------------------------------------------------------------------------------------
// Normalized field metadata / model definition (internal/declaration.ts's output)
// ---------------------------------------------------------------------------------------------

/** Resolved, normalized metadata for one field - what `internal/declaration.ts` turns every public
 *  `FieldType` into, system fields included. */
interface FieldMeta {
  readonly name: string;
  readonly base: ScalarBaseType;
  readonly nullable: boolean;
  readonly isArray: boolean;
}

/** The normalized, frozen result of declaring a model: `internal/declaration.ts`'s output, and the
 *  shape a future `BackendSession.bindModel()` consumes. Named apart from the public declaration
 *  input type on purpose - the two contracts must stay distinguishable even where they overlap. */
interface NormalizedModelDefinition {
  readonly name: string;
  readonly storage: string;
  readonly fields: Readonly<Record<string, FieldMeta>>;
  readonly indexes: readonly IndexDefinition[];
}

// ---------------------------------------------------------------------------------------------
// Portable row / patch (adapter boundary - internal architecture draft's `PortableRow` /
// `PortableUserPatch`)
// ---------------------------------------------------------------------------------------------

/** Recursive JSON value: exactly what a `'json'` field may portably hold - no `Date`, no function,
 *  no other non-JSON runtime value, and no gaps for legal JSON (nested arrays/objects included). */
type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

type PortableScalar = string | number | boolean | null;
type PortableValue = PortableScalar | readonly string[] | JsonValue;

/** A fully-materialized row as adapters read/write it: declared fields plus the four system
 *  fields, all reduced to backend-portable values. */
type PortableRow = Readonly<Record<string, PortableValue>>;

/** A user-supplied patch (never contains system fields - `Model` strips/rejects those before an
 *  adapter ever sees a patch, per the internal architecture draft's write contract). */
type PortableUserPatch = Readonly<Record<string, PortableValue>>;

// ---------------------------------------------------------------------------------------------
// Update command / outcome (internal architecture draft, §Internal Interfaces)
// ---------------------------------------------------------------------------------------------

interface UpdateCommand {
  readonly id: string;
  readonly changes: PortableUserPatch;
  readonly expectedRevision?: number;
  readonly updatedAt: number;
}

type UpdateOutcome =
  | { readonly kind: 'updated'; readonly row: PortableRow }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'conflict' };

// ---------------------------------------------------------------------------------------------
// Schema report (minimal shape - drift detail is a later increment's concern)
// ---------------------------------------------------------------------------------------------

interface SchemaReport {
  readonly ok: boolean;
  readonly warnings: readonly string[];
}

export type {
  FieldMeta,
  JsonValue,
  NormalizedModelDefinition,
  PortableRow,
  PortableScalar,
  PortableUserPatch,
  PortableValue,
  SchemaReport,
  UpdateCommand,
  UpdateOutcome,
};
