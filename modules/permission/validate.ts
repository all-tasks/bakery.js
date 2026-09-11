// Synchronous argument validation shared by every public Permission method (P1-1: argument
// mistakes must throw TypeError synchronously, matching modules/data/Model.ts's contract -
// `expect(() => permission.createNode(bad)).toThrow(TypeError)` must work without `.rejects`).
//
// Every helper here is *synchronous* by construction. Anything that needs a database round trip
// (does this role id exist?) is deliberately not here: those are reference checks, not argument
// checks, and they surface as HttpError from the async implementation.

import type { Condition } from './types.js';

export function assertNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

export function assertOptionalString(
  value: unknown,
  label: string,
): asserts value is string | undefined {
  if (value !== undefined && (typeof value !== 'string' || !value)) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

export function assertPlainObject(value: unknown, label: string): asserts value is object {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

export function assertStringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array`);
  }
  value.forEach((entry, index) => {
    if (typeof entry !== 'string' || !entry) {
      throw new TypeError(`${label}[${index}] must be a non-empty string`);
    }
  });
}

export function assertNoBuiltinField(input: object, label: string): void {
  if ('builtin' in input) {
    throw new TypeError(`${label}.builtin cannot be set through the public API`);
  }
}

export function assertIntegerInRange(
  value: unknown,
  label: string,
  min: number,
  max: number,
): asserts value is number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new TypeError(`${label} must be an integer from ${min} to ${max}`);
  }
}

/** Validates the public shape of a caller-supplied Condition[] (P1-1). This runtime check is what
 *  replaces the previous unvalidated `as Condition[]` assertion at the resolve boundary - a caller
 *  passing `{ field, op: 'nope' }` is now rejected up front instead of being silently mishandled. */
export function assertConditions(
  value: unknown,
  label: string,
): asserts value is readonly Condition[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array`);
  }
  value.forEach((entry, index) => {
    assertPlainObject(entry, `${label}[${index}]`);
    const condition = entry as Record<string, unknown>;
    if (typeof condition.field !== 'string' || !condition.field) {
      throw new TypeError(`${label}[${index}].field must be a non-empty string`);
    }
    if (condition.op !== 'eq' && condition.op !== 'in') {
      throw new TypeError(`${label}[${index}].op must be "eq" or "in"`);
    }
    if (!Object.hasOwn(condition, 'value')) {
      throw new TypeError(`${label}[${index}].value is required`);
    }
    if (condition.ref !== undefined && (typeof condition.ref !== 'string' || !condition.ref)) {
      throw new TypeError(`${label}[${index}].ref must be a non-empty string`);
    }
  });
}
