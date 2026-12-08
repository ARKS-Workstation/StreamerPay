import { defineConfig } from 'vitest/config';

// One shared Vitest run for the whole monorepo. Each workspace folder is a project.
// The global setup gives every run a PostgreSQL 16 cluster (docs/PROGRESS.md M0.3).
export default defineConfig({
  test: {
    passWithNoTests: true,
    globalSetup: ['./packages/testing/src/global-setup.ts'],
    projects: ['apps/*', 'packages/*', 'sdks/conformance', 'tools/*'],
  },
});
