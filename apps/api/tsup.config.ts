import { defineConfig } from 'tsup';

/**
 * The deployable bundle. Workspace packages ship TypeScript source, so they are bundled in; every
 * third-party dependency stays external and is installed from package.json.
 */
export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  noExternal: [/^@sp\//],
});
