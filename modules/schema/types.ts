// Vendored from standardschema.dev, spec v1 (https://standardschema.dev). Not imported from
// `@standard-schema/spec` on purpose - see modules/schema/README.md for why (bakery.js has no
// build step, so `package.json`'s `main` is `index.ts` and consumers' `tsc` resolves this file
// directly; a type-only package would have to be a real `dependency`, not a `devDependency`, and
// the framework is actively trimming runtime dependencies, not adding one for a pure interface).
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

/** Route `meta.schema` shape - MVP only accepts registry ids (strings), not inline schemas. See
 *  modules/schema/README.md for the reasoning. `headers`/`responses` are deliberately NOT part of
 *  this type - they are reserved key names, documented but unimplemented; see README. */
export type SchemaRef = string;

export interface SchemaMeta {
  params?: SchemaRef;
  query?: SchemaRef;
  body?: SchemaRef;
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

export { isStandardSchema };
