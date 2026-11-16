// Vendored from standardschema.dev: the Standard Schema v1 interface
// (https://standardschema.dev) and the Standard JSON Schema v1 protocol
// (https://standardschema.dev/json-schema). Not imported from `@standard-schema/spec` on purpose
// - see modules/schema/README.md for why (bakery.js has no build step, so `package.json`'s
// `main` is `index.ts` and consumers' `tsc` resolves this file directly; a type-only package
// would have to be a real `dependency`, not a `devDependency`, and the framework is actively
// trimming runtime dependencies, not adding one for a pure interface).
// TypeScript's structural typing makes this safe: any Zod v4 / Valibot / TypeBox schema already
// satisfies this shape without needing to import the same nominal type.
//
// Sync responsibility: if standardschema.dev ships a v2 spec, this file must be updated by hand -
// see `isStandardSchema()` below for the runtime guard that warns (but does not reject) schemas
// declaring a version other than 1.

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1.Props<Input, Output>;
}

export declare namespace StandardSchemaV1 {
  export interface Props<Input, Output> {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => Result<Output> | Promise<Result<Output>>;
    readonly types?: Types<Input, Output> | undefined;
  }

  export type Result<Output> = SuccessResult<Output> | FailureResult;

  export interface SuccessResult<Output> {
    readonly value: Output;
    readonly issues?: undefined;
  }

  export interface FailureResult {
    readonly issues: ReadonlyArray<Issue>;
  }

  export interface Issue {
    readonly message: string;
    readonly path?: ReadonlyArray<PropertyKey | PathSegment> | undefined;
  }

  export interface PathSegment {
    readonly key: PropertyKey;
  }

  export interface Types<Input, Output> {
    readonly input: Input;
    readonly output: Output;
  }
}

/**
 * Vendored Standard JSON Schema v1 protocol type (https://standardschema.dev/json-schema). It is a
 * vendor extension *orthogonal* to Standard Schema validation: `~standard.validate` proves a value
 * can be parsed, `~standard.jsonSchema.input/output` proves a schema can be described. Zod v4
 * implements both; a validator that only implements the first must be paired with an explicit
 * `jsonSchema` converter on `SchemaRegistry` before directional export works (see
 * `modules/schema/jsonSchema.ts`).
 */
export interface StandardJSONSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardJSONSchemaV1.Props<Input, Output>;
}

export declare namespace StandardJSONSchemaV1 {
  export interface Props<Input = unknown, Output = Input>
    extends StandardSchemaV1.Props<Input, Output> {
    readonly jsonSchema: Converter;
  }

  /** Directional JSON Schema generation. May throw when a construct cannot be expressed. */
  export interface Converter {
    readonly input: (options: Options) => Record<string, unknown>;
    readonly output: (options: Options) => Record<string, unknown>;
  }

  /** Dialect targets defined by the protocol; this module only generates `draft-2020-12`. */
  export type Target = 'draft-2020-12' | 'draft-07' | 'openapi-3.0' | ({} & string);

  export interface Options {
    readonly target: Target;
    readonly libraryOptions?: Record<string, unknown> | undefined;
  }
}

/** One formatted validation failure, as it appears in `HttpError`'s `details.issues`. */
export interface SchemaIssue {
  source: 'params' | 'query' | 'body';
  path: string;
  message: string;
}

/**
 * isStandardSchema - Runtime guard: does `value` satisfy the Standard Schema v1 shape closely
 *                     enough to be registered? Checks presence of `~standard` and that
 *                     `~standard.validate` is a function (the only two things this module
 *                     actually calls). `~standard.version !== 1` is not rejected - it is warned
 *                     about and the schema is still accepted, following this codebase's existing
 *                     "bad argument -> TypeError, non-fatal -> console.warn" split (see
 *                     `modules/router/validateArgument.ts:11-16`).
 *
 * @param {unknown} value - Candidate schema.
 * @returns {value is StandardSchemaV1} Whether `value` can be registered as a Standard Schema.
 */
function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const standard = (value as Record<string, unknown>)['~standard'];

  if (typeof standard !== 'object' || standard === null || Array.isArray(standard)) {
    return false;
  }

  const props = standard as Record<string, unknown>;

  if (typeof props.validate !== 'function') {
    return false;
  }

  if (props.version !== 1) {
    console.warn(
      `schema vendor "${String(props.vendor)}" declares "~standard.version" ${String(props.version)}, expected 1 - this vendored type was written against spec v1, behavior for other versions is not guaranteed`,
    );
  }

  return true;
}

/**
 * isStandardJSONSchema - Runtime guard: does `value` expose the `~standard.jsonSchema` converter
 *                        protocol, i.e. both `input` and `output` functions? It deliberately does
 *                        not re-check the validation side - `SchemaRegistry.register()` already
 *                        enforces `~standard.validate`; this guard is only about export
 *                        capability. Shapes are checked, never vendor names: any library that
 *                        implements the protocol is accepted.
 *
 * @param {unknown} value - Candidate schema.
 * @returns {value is StandardJSONSchemaV1} Whether the schema can export directional JSON Schema.
 */
function isStandardJSONSchema(value: unknown): value is StandardJSONSchemaV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const standard = (value as Record<string, unknown>)['~standard'];

  if (typeof standard !== 'object' || standard === null || Array.isArray(standard)) {
    return false;
  }

  const converter = (standard as Record<string, unknown>).jsonSchema;

  if (typeof converter !== 'object' || converter === null || Array.isArray(converter)) {
    return false;
  }

  const props = converter as Record<string, unknown>;

  return typeof props.input === 'function' && typeof props.output === 'function';
}

export { isStandardJSONSchema, isStandardSchema };
