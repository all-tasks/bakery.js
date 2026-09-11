// Deep-freezes an object graph so a caller holding a reference cannot mutate authorization
// semantics after the fact (P1-5). Conditions carry arbitrary JSON `value`s, so a shallow
// Object.freeze on the condition itself would still let `payload.conditions[0].value.x = ...`
// through. `seen` makes cyclic graphs terminate.
export function deepFreeze<T>(value: T, seen: Set<object> = new Set()): T {
  if (!value || typeof value !== 'object') return value;
  const container = value as object;
  if (seen.has(container)) return value;
  seen.add(container);
  Object.freeze(container);
  for (const entry of Object.values(value as Record<string, unknown>)) {
    deepFreeze(entry, seen);
  }
  return value;
}
