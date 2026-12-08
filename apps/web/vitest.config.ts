import { defineProject } from 'vitest/config';

/**
 * The web app's tests. Next.js keeps `jsx: preserve` in tsconfig.json for its own compiler, so
 * the tests that render a layout component compile JSX with the automatic runtime here.
 */
export default defineProject({
  oxc: { jsx: { runtime: 'automatic' } },
  test: { name: '@sp/web' },
});
