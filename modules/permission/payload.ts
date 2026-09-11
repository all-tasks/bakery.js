import { deepFreeze } from './deepFreeze.js';
import type { Condition, SessionPermissionPayload } from './types.js';

export function freezePayload(
  payload: {
    userId: string;
    epoch: number;
    roles: string[];
    scopes: string[];
    apis: string[];
    conditions: Condition[];
  },
  now: number,
): SessionPermissionPayload {
  // Built via an explicitly-typed local so the literal `version: 1` keeps its literal type, then
  // deep-frozen: a shallow freeze would leave nested condition values writable (P1-5).
  const frozen: SessionPermissionPayload = {
    version: 1,
    userId: payload.userId,
    issuedAt: now,
    epoch: payload.epoch,
    roles: payload.roles,
    scopes: payload.scopes,
    apis: payload.apis,
    conditions: payload.conditions,
  };
  return deepFreeze(frozen);
}

export function isPayload(value: unknown): value is SessionPermissionPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Record<string, unknown>;
  return (
    payload.version === 1 &&
    typeof payload.userId === 'string' &&
    typeof payload.issuedAt === 'number' &&
    Number.isFinite(payload.issuedAt) &&
    typeof payload.epoch === 'number' &&
    Number.isFinite(payload.epoch) &&
    ['roles', 'scopes', 'apis'].every(
      (name) =>
        Array.isArray(payload[name]) && payload[name].every((entry) => typeof entry === 'string'),
    ) &&
    Array.isArray(payload.conditions)
  );
}

export function copyPayload(
  payload: SessionPermissionPayload,
  now: number,
): SessionPermissionPayload {
  return freezePayload(
    {
      userId: payload.userId,
      epoch: payload.epoch,
      roles: [...payload.roles],
      scopes: [...payload.scopes],
      apis: [...payload.apis],
      conditions: [...payload.conditions],
    },
    now,
  );
}
