import { pathToFileURL } from 'node:url';

import { describe, expect, test } from 'vitest';

import scanGlobFiles from '../../../modules/router/glob.ts';

function stubBun({ files = [], exists = true } = {}) {
  const hadBun = Object.hasOwn(globalThis, 'Bun');
  const realBun = globalThis.Bun;
  const captured = [];

  class FakeGlob {
    constructor(pattern) {
      this.pattern = pattern;
    }

    async *scan(options) {
      captured.push({ pattern: this.pattern, options });

      for (const file of files) {
        yield file;
      }
    }
  }

  globalThis.Bun = {
    Glob: FakeGlob,
    file: () => ({ exists: async () => exists }),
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

describe('module "router" - scanGlobFiles', () => {
  test('resolves a literal path directly', async () => {
    const stub = stubBun({ exists: true });

    try {
      await expect(scanGlobFiles('/app/routes/users.js')).resolves.toEqual([
        pathToFileURL('/app/routes/users.js').href,
      ]);
    } finally {
      stub.restore();
    }
  });

  test('returns nothing for a missing literal path', async () => {
    const stub = stubBun({ exists: false });

    try {
      await expect(scanGlobFiles('/app/routes/users.js')).resolves.toEqual([]);
    } finally {
      stub.restore();
    }
  });

  test('scans patterns with Bun.Glob and returns file URLs', async () => {
    const files = ['/app/a.js', '/app/b.js'];
    const stub = stubBun({ files });

    try {
      await expect(scanGlobFiles('routes/*.js')).resolves.toEqual(
        files.map((file) => pathToFileURL(file).href),
      );
      expect(stub.captured[0].options).toEqual({ absolute: true, followSymlinks: true });
    } finally {
      stub.restore();
    }
  });

  test('treats a leading ! as a pattern, not a literal path', async () => {
    const stub = stubBun({ files: ['/app/a.js'] });

    try {
      await expect(scanGlobFiles('!**/*.js')).resolves.toEqual([pathToFileURL('/app/a.js').href]);
      expect(stub.captured[0].pattern).toBe('!**/*.js');
    } finally {
      stub.restore();
    }
  });
});
