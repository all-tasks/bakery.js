// Disposable sqlite databases for the data-next contract runs. A test helper, never a test -
// `bun test` only collects `*.test.js`.
//
// One registry per caller, so two test files never share a temp directory. `key` is how a caller
// asks for *the same* database twice: a second `Data` over one file is what "another independent
// session" means for sqlite, which is what the contract's storage-reuse and concurrency cases need.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Data from '../../../modules/data-next/index.js';

function createStore(label) {
  const directories = [];
  const files = new Map();

  function newDirectory() {
    const directory = mkdtempSync(join(tmpdir(), `bakery-data-next-${label}-`));
    directories.push(directory);
    return directory;
  }

  function fileFor(key) {
    let file = files.get(key);
    if (!file) {
      file = join(newDirectory(), `${key}.sqlite`);
      files.set(key, file);
    }
    return file;
  }

  return {
    createData: ({ key = crypto.randomUUID() } = {}) =>
      new Data({ name: label, dialect: 'sqlite', file: fileFor(key) }),
    fileFor,
    newDirectory,
    cleanup() {
      for (const directory of directories.splice(0)) {
        rmSync(directory, { force: true, recursive: true });
      }
      files.clear();
    },
  };
}

export { createStore };
