import { defineConfig, type Options } from 'tsup';

import { buildOverlay } from '../../packages/overlay/src/build';

/**
 * The stream overlay's page is made here, once, and stands in the bundle as text: `page.ts` makes it
 * when it is loaded, which is for development and the tests. A bundle without it would start and
 * then have to build it from sources that are not there, so there is none.
 */
const overlay: NonNullable<Options['esbuildPlugins']>[number] = {
  name: 'overlay',
  setup({ onLoad, onEnd }) {
    let made = false;
    onLoad({ filter: /packages[\\/]overlay[\\/]src[\\/]page\.ts$/ }, async () => {
      made = true;
      return { contents: `export const overlayPage = ${JSON.stringify(await buildOverlay())};` };
    });
    onEnd(() => (made ? {} : { errors: [{ text: 'the overlay page is not in the bundle' }] }));
  },
};

/**
 * The deployable bundle. Workspace packages ship TypeScript source, so they are bundled in, with
 * whatever they import that this app does not list as a dependency (React Email, for one); the
 * app's own dependencies stay external and are installed from package.json. Bundled CommonJS
 * code (react-dom/server) calls require(), which an ESM bundle lacks, so the banner provides it.
 */
export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  noExternal: [/^@sp\//],
  esbuildPlugins: [overlay],
  banner: {
    js: "import { createRequire as __spCreateRequire } from 'node:module'; const require = __spCreateRequire(import.meta.url);",
  },
});
