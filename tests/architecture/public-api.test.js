import { describe, expect, test } from 'bun:test';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as publicApi from '../../index.js';
import { createContext } from '../../lib/context.js';
import { runSteps } from '../../lib/steps.js';
import * as dataApi from '../../modules/data/index.js';
import * as openapiApi from '../../modules/openapi/index.js';
import * as permissionApi from '../../modules/permission/index.js';
import * as resourcesApi from '../../modules/resources/index.js';
import * as routerApi from '../../modules/router/index.js';
import * as schemaApi from '../../modules/schema/index.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const rootExports = { ...publicApi };
const titleSchema = {
  '~standard': {
    version: 1,
    vendor: 'public-api-test',
    validate(value) {
      return typeof value?.title === 'string' && value.title.length > 0
        ? { value: { title: value.title.trim() } }
        : { issues: [{ message: 'Title is required', path: ['title'] }] };
    },
  },
};

async function linkDependencies(packageRoot, destination, linked = new Set()) {
  const metadata = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  const require = createRequire(join(packageRoot, 'package.json'));
  for (const name of Object.keys(metadata.dependencies ?? {})) {
    if (linked.has(name)) continue;
    linked.add(name);
    const manifest = require.resolve(`${name}/package.json`);
    const dependencyRoot = dirname(manifest);
    const target = join(destination, name);
    await mkdir(join(target, '..'), { recursive: true });
    await symlink(dependencyRoot, target, 'dir');
    await linkDependencies(dependencyRoot, destination, linked);
  }
  return linked;
}

describe('architecture - public package API', () => {
  test('preserves existing exports and forwards every data/schema runtime export', () => {
    expect(publicApi.default).toBe(publicApi.Bakery);
    for (const barrel of [permissionApi, resourcesApi, routerApi, dataApi, schemaApi, openapiApi]) {
      for (const [name, value] of Object.entries(barrel)) {
        if (name !== 'default') expect(rootExports[name]).toBe(value);
      }
    }
    for (const name of ['Bakery', 'HttpError', 'errorBoundary', 'jsonErrorHandler']) {
      expect(typeof rootExports[name]).toBe('function');
    }
  });

  test('declares, prepares, writes, reads, counts, and closes a real SQLite model', async () => {
    const data = new publicApi.Data({ name: 'public', dialect: 'sqlite', file: ':memory:' });
    const posts = data.model('post', { fields: { title: 'string' } });
    try {
      await data.open();
      // The first command prepares storage; Model has no public prepare() method.
      expect(await posts.count()).toBe(0);
      const row = await posts.create({ title: 'Hello' });
      expect(row.revision).toBe(1);
      expect(await posts.findById(row.id)).toEqual(row);
      expect(await posts.count({ where: { title: 'Hello' } })).toBe(1);
      await expect(posts.create({ title: 42 })).rejects.toBeInstanceOf(publicApi.DataError);
    } finally {
      await data.close();
    }
    expect(data.state).toBe('closed');
    await expect(posts.count()).rejects.toBeInstanceOf(publicApi.DataError);
  });

  test('validates actual routed requests using root SchemaRegistry/validate/assertSchemaRefs', async () => {
    const registry = new publicApi.SchemaRegistry().register('post.create', titleSchema);
    const router = new publicApi.Router();
    router
      .addRoute('POST:/posts', publicApi.validate({ registry }), (context) => {
        context.response.status = 200;
        context.response.body = context.valid.body;
      })
      .updateMeta({
        request: {
          body: { required: true, content: { 'application/json': { schema: 'post.create' } } },
        },
      });
    expect(publicApi.assertSchemaRefs(router.getAllRoutes(), registry)).toEqual({
      total: 1,
      withSchema: 1,
    });
    for (const [body, status, result] of [
      [{ title: ' Hello ' }, 200, { title: 'Hello' }],
      [{ title: '' }, 400, { error: 'Validation Failed' }],
    ]) {
      const context = createContext(
        new Request('http://localhost/posts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
      await runSteps(
        [publicApi.errorBoundary(publicApi.jsonErrorHandler), router.routing()],
        context,
      );
      const response = context.response();
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject(result);
    }
  });

  test('an isolated package-name consumer needs only declared runtime dependencies', async () => {
    // An explicit /tmp parent avoids both repository ancestors and TMPDIR overrides.
    const sandbox = await mkdtemp('/tmp/bakery-public-api-');
    try {
      const nodeModules = join(sandbox, 'node_modules');
      const packageRoot = join(nodeModules, '@all-tasks/bakery.js');
      await mkdir(packageRoot, { recursive: true });
      for (const path of ['package.json', 'index.ts', 'lib', 'modules', 'utils']) {
        await cp(join(root, path), join(packageRoot, path), { recursive: true });
      }
      expect((await lstat(packageRoot)).isSymbolicLink()).toBe(false);
      const linked = await linkDependencies(root, nodeModules);
      expect(linked.has('pg')).toBe(false);
      expect(linked.has('mongodb')).toBe(false);
      const demo = await readFile(join(root, 'demos/18.public-api/index.js'), 'utf8');
      expect(demo).toContain("from '../../index.js'");
      await writeFile(
        join(sandbox, 'consumer.js'),
        demo.replace("from '../../index.js'", "from '@all-tasks/bakery.js'"),
      );
      await writeFile(
        join(sandbox, 'check-drivers.js'),
        `
        import { Data, DataError } from '@all-tasks/bakery.js';
        for (const parent of ['.', './node_modules/@all-tasks/bakery.js']) {
          for (const driver of ['pg', 'mongodb']) {
            let resolved = false;
            try { Bun.resolveSync(driver, import.meta.dir + '/' + parent); resolved = true; }
            catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }
            if (resolved) throw new Error('Optional driver resolved: ' + driver);
          }
        }
        for (const dialect of ['postgres', 'mongo']) {
          const data = new Data({ name: 'missingDriver', dialect,
            url: 'postgres://localhost/unused', database: 'unused' });
          try {
            await data.open();
            throw new Error('Opened without an optional driver: ' + dialect);
          } catch (error) {
            if (!(error instanceof DataError) || error.code !== 'unsupported') throw error;
          } finally { await data.close(); }
        }
        console.info('optional drivers unavailable');
      `,
      );
      for (const [script, marker] of [
        ['check-drivers.js', 'optional drivers unavailable'],
        ['consumer.js', 'done: SQLite CRUD, schema validation, and close passed'],
      ]) {
        const child = Bun.spawn([process.execPath, '--no-install', join(sandbox, script)], {
          cwd: sandbox,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [status, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
        expect(stdout).toContain(marker);
      }
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
