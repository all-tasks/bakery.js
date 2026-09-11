// Audit trail shape/pagination (P1-5), the DataError handling boundary and retry policy (P1-2),
// and the epoch/audit failure-consistency invariants inherited from the P0 round.

import { describe, expect, spyOn, test } from 'bun:test';

import { HttpError } from '#lib/errors';
import { DataError, Model } from '#modules/data';
import { toHttpError, withBoundedRetry } from '#modules/permission';

import { createPermissionFixture } from './permission.fixture.js';

const STATUS_BY_CODE = {
  unique_violation: 409,
  conflict: 409,
  not_found: 404,
  invalid_data: 422,
  not_connected: 503,
  unsupported: 501,
  schema_drift: 500,
  busy: 503,
};

describe('module "permission" - audit and errors', () => {
  const { createPermission } = createPermissionFixture();

  test('increments epoch and writes audit records on authorization writes', async () => {
    const permission = createPermission();
    const before = await permission.resolvePermissions('nobody');
    await permission.createNode({ name: 'audited', apis: [] });
    const after = await permission.resolvePermissions('nobody');
    expect(after.epoch).toBe(before.epoch + 1);
    expect((await permission.listAudit()).length).toBe(1);
  });

  test('uses the injected clock for audit timestamps', async () => {
    const permission = createPermission({ now: () => 123_456 });
    await permission.createNode({ name: 'clocked', apis: [] });
    expect((await permission.listAudit())[0].at).toBe(123_456);
  });

  // P1-5: the audited entity's revision is a real column, and `via` records the actual origin
  // instead of the old `internal:<revision>` encoding.
  test('stores the entity revision in its own column and the real origin in via', async () => {
    const permission = createPermission();
    const node = await permission.createNode({ name: 'revision-node', apis: [] });
    const role = await permission.createRole({ name: 'revision-role', grants: [node.id] });
    await permission.upsertUser('revision-user', { roles: [role.id] });
    const entries = await permission.listAudit();
    const created = entries.find((entry) => entry.targetType === 'node');
    expect(created.entityRevision).toBe(node.revision);
    expect(created.via).toBe('createNode');
    expect(created.via.startsWith('internal:')).toBe(false);
    expect(entries.map((entry) => entry.via)).toEqual(['createNode', 'createRole', 'upsertUser']);
  });

  test('paginates the audit log explicitly with a stable order', async () => {
    const permission = createPermission();
    for (let index = 0; index < 5; index += 1) {
      await permission.createNode({ name: `paged-${index}`, apis: [] });
    }
    const all = await permission.listAudit({ limit: 200 });
    const first = await permission.listAudit({ limit: 2 });
    const second = await permission.listAudit({ limit: 2, offset: 2 });
    expect(all.length).toBe(5);
    expect(first.map((entry) => entry.id)).toEqual(all.slice(0, 2).map((entry) => entry.id));
    expect(second.map((entry) => entry.id)).toEqual(all.slice(2, 4).map((entry) => entry.id));
    // A stable order means re-running the same page returns the same rows.
    expect((await permission.listAudit({ limit: 2 })).map((entry) => entry.id)).toEqual(
      first.map((entry) => entry.id),
    );
  });

  test('filters the audit log by op, target type, and target id', async () => {
    const permission = createPermission();
    const node = await permission.createNode({ name: 'filter-node', apis: [] });
    await permission.setNodeApis(node.id, ['GET:/filtered']);
    expect((await permission.listAudit({ op: 'create' })).length).toBe(1);
    expect((await permission.listAudit({ op: 'update', targetType: 'node' })).length).toBe(1);
    expect((await permission.listAudit({ targetId: node.id })).length).toBe(2);
    expect(await permission.listAudit({ targetId: 'missing' })).toEqual([]);
  });

  test('maps every known DataError code to a deterministic status without leaking unknowns', () => {
    for (const [code, status] of Object.entries(STATUS_BY_CODE)) {
      expect(toHttpError(new DataError(code, 'boom')).status).toBe(status);
    }
    // `busy` is lock contention ("retry later"), never a stale-revision conflict.
    expect(toHttpError(new DataError('busy', 'locked')).status).not.toBe(409);
    expect(toHttpError(new DataError('busy', 'locked')).status).toBe(503);
    const unknown = toHttpError(new Error('dsn=postgres://secret'));
    expect(unknown.status).toBe(500);
    expect(unknown.expose).toBe(false);
    expect(unknown.message).not.toContain('secret');
    const passthrough = new HttpError(403, 'nope');
    expect(toHttpError(passthrough)).toBe(passthrough);
    // A 4xx mapping stays exposed to the client; a 5xx one does not.
    expect(toHttpError(new DataError('not_found', 'x')).expose).toBe(true);
    expect(toHttpError(new DataError('schema_drift', 'x')).expose).toBe(false);
  });

  test('retries only retryable codes and preserves the original code on exhaustion', async () => {
    let attempts = 0;
    const busy = await withBoundedRetry(async () => {
      attempts += 1;
      throw new DataError('busy', 'locked');
    }, 3).catch((error) => error);
    expect(attempts).toBe(1); // busy is not retryable
    expect(busy.code).toBe('busy');

    attempts = 0;
    const conflict = await withBoundedRetry(async () => {
      attempts += 1;
      throw new DataError('conflict', 'stale revision');
    }, 3).catch((error) => error);
    expect(attempts).toBe(3);
    expect(conflict).toBeInstanceOf(DataError);
    expect(conflict.code).toBe('conflict'); // code survives exhaustion

    attempts = 0;
    await expect(
      withBoundedRetry(async () => {
        attempts += 1;
        return 'ok';
      }, 3),
    ).resolves.toBe('ok');
    expect(attempts).toBe(1);
  });

  // P0-7: epoch-first ordering means an epoch write failure must block the entity write entirely.
  test('blocks the entity write entirely when the epoch write fails, leaving no orphaned mutation', async () => {
    const permission = createPermission();
    const originalCreate = Model.prototype.create;
    const spy = spyOn(Model.prototype, 'create').mockImplementation(function (data) {
      if ('name' in data && 'value' in data && Object.keys(data).length === 2) {
        throw new Error('epoch store unavailable');
      }
      return originalCreate.call(this, data);
    });
    try {
      await expect(permission.createNode({ name: 'epoch-fault', apis: [] })).rejects.toThrow(
        'epoch store unavailable',
      );
    } finally {
      spy.mockRestore();
    }
    // If the earlier attempt had committed the node despite the epoch failure, this would throw a
    // unique_violation DataError instead of resolving - the name would already be taken.
    await expect(permission.createNode({ name: 'epoch-fault', apis: [] })).resolves.toBeDefined();
  });

  // Audit is written last, so an audit failure still leaves the epoch advanced and the entity
  // committed - the residual gap is an incomplete audit trail, never a stale epoch.
  test('advances the epoch and commits the entity even when the trailing audit write fails', async () => {
    const permission = createPermission();
    const before = await permission.resolvePermissions('audit-fault-probe');
    const originalCreate = Model.prototype.create;
    const spy = spyOn(Model.prototype, 'create').mockImplementation(function (data) {
      if ('op' in data && 'targetType' in data) throw new Error('audit store unavailable');
      return originalCreate.call(this, data);
    });
    try {
      await expect(permission.createNode({ name: 'audit-fault', apis: [] })).rejects.toThrow(
        'audit store unavailable',
      );
    } finally {
      spy.mockRestore();
    }
    const after = await permission.resolvePermissions('audit-fault-probe');
    expect(after.epoch).toBe(before.epoch + 1);
    // The node was in fact created despite the audit failure - proven by the unique_violation.
    await expect(permission.createNode({ name: 'audit-fault', apis: [] })).rejects.toThrow();
  });

  test('does not double-audit when two concurrent grant updates conflict', async () => {
    const permission = createPermission();
    const node = await permission.createNode({ name: 'audit-race-node', apis: [] });
    const role = await permission.createRole({ name: 'audit-race-role', grants: [] });
    const outcomes = await Promise.allSettled([
      permission.updateRoleGrants(role.id, [node.id]),
      permission.updateRoleGrants(role.id, [node.id]),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled').length).toBe(1);
    const updates = await permission.listAudit({ op: 'update', targetType: 'role' });
    expect(updates.length).toBe(1);
  });
});
