import { DataError } from '#modules/data';

import { deepFreeze } from './deepFreeze.js';
import type { Condition } from './types.js';

function key(value: unknown): string {
  return JSON.stringify(value);
}

export function mergeConditions(conditions: readonly Condition[]): Condition[] {
  const groups = new Map<string, Map<string, unknown>>();
  for (const condition of conditions) {
    const values =
      condition.op === 'in' && Array.isArray(condition.value) ? condition.value : [condition.value];
    const group = groups.get(condition.field) ?? new Map<string, unknown>();
    values.forEach((value) => {
      group.set(key(value), value);
    });
    groups.set(condition.field, group);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([field, group]) => {
      const values = [...group.values()].sort((left, right) => key(left).localeCompare(key(right)));
      // Every value reachable from a merged condition is deep-frozen (P1-5): an `eq` value that is
      // itself an object/array would otherwise stay mutable through the payload the session layer
      // hands to a handler, letting the caller rewrite the data-permission semantics it received.
      return deepFreeze({
        field,
        op: values.length === 1 ? ('eq' as const) : ('in' as const),
        value: values.length === 1 ? values[0] : values,
      });
    });
}

/**
 * Runtime validation of a stored `conditions` JSON column (P1-1). Stored values were previously
 * trusted via an unchecked `as Condition[]` assertion, which silently accepted junk written through
 * the channel-2 escape hatch. Anything that no longer matches the declared shape surfaces as
 * `DataError('invalid_data')` - a code `toHttpError` maps deterministically - instead of producing
 * a payload with unusable conditions.
 */
export function toConditions(value: unknown, context: string): Condition[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new DataError('invalid_data', `${context} must be a JSON array of conditions`);
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DataError('invalid_data', `${context}[${index}] must be an object`);
    }
    const condition = entry as Record<string, unknown>;
    if (typeof condition.field !== 'string' || !condition.field) {
      throw new DataError('invalid_data', `${context}[${index}].field must be a non-empty string`);
    }
    if (condition.op !== 'eq' && condition.op !== 'in') {
      throw new DataError('invalid_data', `${context}[${index}].op must be "eq" or "in"`);
    }
    const normalized: Condition = {
      field: condition.field,
      op: condition.op,
      value: condition.value,
      ...(condition.ref !== undefined && { ref: condition.ref as string }),
    };
    return deepFreeze(normalized);
  });
}

export function toConditionMap(
  conditions: readonly Condition[],
): Readonly<Record<string, readonly unknown[]>> {
  const entries = mergeConditions(conditions).map((condition) => [
    condition.field,
    deepFreeze(
      condition.op === 'in' && Array.isArray(condition.value)
        ? [...condition.value]
        : [condition.value],
    ),
  ]);
  return Object.freeze(Object.fromEntries(entries));
}
