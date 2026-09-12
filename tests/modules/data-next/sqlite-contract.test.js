import { afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Data from '../../../modules/data-next/index.js';
import { runContractSuite } from './contract/suite.js';

const directories = [];
const files = new Map();

function createData({ key = crypto.randomUUID() } = {}) {
  let file = files.get(key);
  if (!file) {
    const directory = mkdtempSync(join(tmpdir(), 'bakery-data-next-contract-'));
    directories.push(directory);
    file = join(directory, `${key}.sqlite`);
    files.set(key, file);
  }
  return new Data({ name: 'contract', dialect: 'sqlite', file });
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
  files.clear();
});

runContractSuite({
  name: 'sqlite',
  createData,
  cleanup: async () => {},
  capabilities: {
    openFailureRetry() {
      const directory = mkdtempSync(join(tmpdir(), 'bakery-data-next-contract-'));
      directories.push(directory);
      return {
        data: new Data({ name: 'contract', dialect: 'sqlite', file: directory }),
        async repair() {
          rmSync(directory, { recursive: true, force: true });
          writeFileSync(directory, '');
        },
      };
    },
  },
});
