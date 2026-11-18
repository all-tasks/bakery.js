import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, test, vi } from 'vitest';

import { Router } from '#modules/router';

const fixture = fileURLToPath(new URL('./globmerge.fixture.js', import.meta.url));
const badFixture = fileURLToPath(new URL('./globmerge-bad.fixture.js', import.meta.url));
const missingFixture = fileURLToPath(new URL('./globmerge-missing.fixture.js', import.meta.url));

function stubBun(files) {
  const hadBun = Object.hasOwn(globalThis, 'Bun');
  const realBun = globalThis.Bun;
  const captured = [];

  class FakeGlob {
    constructor(pattern) {
      this.pattern = pattern;
    }

    async *scan(options) {
      captured.push({ pattern: this.pattern, options });

      for (const file of files()) {
        yield file;
      }
    }
  }

  globalThis.Bun = {
    Glob: FakeGlob,
    file: () => ({ exists: async () => true }),
    pathToFileURL: (file) => pathToFileURL(file),
  };

  return {
    captured,
    restore() {
      if (hadBun) {
        globalThis.Bun = realBun;
      } else {
        delete globalThis.Bun;
      }
    },
  };
}

describe('module "router" - globMerge', async () => {
  test('imports matched modules, skips non-routers and reports import failures', async () => {
    const router = new Router();
    const stub = stubBun(() => [fixture, badFixture, missingFixture]);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await router.globMerge('.fixtures/*.js');

      expect(stub.captured[0]).toEqual({
        pattern: '.fixtures/*.js',
        options: { absolute: true, followSymlinks: true },
      });
      expect(info).toHaveBeenCalledWith(expect.stringContaining('globMerge: file://'));
      expect(router.getAllRoutes().map((route) => route.path)).toEqual(['GET:/globbed']);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('should export a instance of Router'),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('merge'));
    } finally {
      stub.restore();
      info.mockRestore();
      warn.mockRestore();
    }
  });

  test('keeps dot matching off for patterns without a hidden segment', async () => {
    const router = new Router();
    const stub = stubBun(() => [fixture]);

    try {
      await router.globMerge('fixtures/*.js');

      expect(stub.captured[0].options).toEqual({ absolute: true, followSymlinks: true });
    } finally {
      stub.restore();
    }
  });

  test('logs and rethrows scan failures', async () => {
    const router = new Router();
    const stub = stubBun(() => {
      throw new Error('scan failed');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(router.globMerge('fixtures/*.js')).rejects.toThrow('scan failed');
      expect(error).toHaveBeenCalledWith('globMerge error: scan failed');
    } finally {
      stub.restore();
      error.mockRestore();
    }
  });

  test('logs and rethrows non-Error scan failures', async () => {
    const router = new Router();
    const stub = stubBun(() => {
      throw 'string scan failure';
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(router.globMerge('fixtures/*.js')).rejects.toBe('string scan failure');
      expect(error).toHaveBeenCalledWith('globMerge error: string scan failure');
    } finally {
      stub.restore();
      error.mockRestore();
    }
  });

  test('imports a literal absolute file path', async () => {
    const router = new Router();
    const stub = stubBun(() => []);

    try {
      await router.globMerge(fixture);

      expect(router.getAllRoutes().map((route) => route.path)).toEqual(['GET:/globbed']);
    } finally {
      stub.restore();
    }
  });

  test('rejects an empty glob path before touching Bun globals', async () => {
    const router = new Router();

    await expect(router.globMerge('')).rejects.toThrow(TypeError);
  });
});
