import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Router } from '#modules/router';

const pathsOf = (router: Router): string[] => {
  const routes = router.getAllRoutes('array');

  return Array.isArray(routes) ? routes.map((route) => route.path) : [];
};

const moduleSource = (path: string) => `import { Router } from '#modules/router';

const router = new Router();
router.addRoute('GET:${path}', async function handler() {});
export default router;
`;

const dir = mkdtempSync('globmerge-real-');

try {
  mkdirSync(join(dir, 'sub'), { recursive: true });
  mkdirSync(join(dir, '.hidden'), { recursive: true });
  writeFileSync(join(dir, 'visible.js'), moduleSource('/visible'));
  writeFileSync(join(dir, 'sub/nested.js'), moduleSource('/nested'));
  writeFileSync(join(dir, '.secret.js'), moduleSource('/secret'));
  writeFileSync(join(dir, '.hidden/inside.js'), moduleSource('/hidden'));

  const globbed = new Router();
  await globbed.globMerge(`${dir}/**/*.js`);

  const literal = new Router();
  await literal.globMerge(join(process.cwd(), dir, 'visible.js'));

  console.log(
    JSON.stringify({
      globbed: pathsOf(globbed).sort(),
      literal: pathsOf(literal),
    }),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
