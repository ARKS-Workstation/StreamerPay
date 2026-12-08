/**
 * Run after `next build` (CI): proves the production build has no development-only page, such as
 * the `/dev/design` gallery or a layout preview (`/dashboard/dev`), any route with a `dev`
 * segment (design 12.7). Exits 1 naming any it finds.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '.next');
const manifest = JSON.parse(await readFile(join(dir, 'app-path-routes-manifest.json'), 'utf8'));
const routes = Object.values(manifest);
const devRoutes = routes.filter((route) => route.split('/').includes('dev'));
if (routes.length === 0) {
  console.error('The build has no routes: run `next build` first.');
  process.exit(1);
}
if (devRoutes.length > 0) {
  console.error(`Development-only pages in the production build: ${devRoutes.join(', ')}`);
  process.exit(1);
}
console.info(`No development-only pages among ${routes.length} routes.`);
