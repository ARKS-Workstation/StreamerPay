import { defineConfig } from 'tsup';

/**
 * The deployable bundle. Workspace packages ship TypeScript source, so they are bundled in, with
 * whatever they import that this app does not list as a dependency (React Email, for one); the
 * app's own dependencies stay external and are installed from package.json. Bundled CommonJS
 * code (react-dom/server) calls require(), which an ESM bundle lacks, so the banner provides it.
 */
export default defineConfig({
  // render-check: renders an email from the built bundle, which CI runs after the build.
  entry: ['src/main.ts', 'src/render-check.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  noExternal: [/^@sp\//],
  banner: {
    js: "import { createRequire as __spCreateRequire } from 'node:module'; const require = __spCreateRequire(import.meta.url);",
  },
});
