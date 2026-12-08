import { defineConfig } from 'vitest/config';

// One shared Vitest run for the whole monorepo. Each workspace folder is a project.
export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: ['apps/*', 'packages/*', 'sdks/conformance', 'tools/*'],
  },
});
