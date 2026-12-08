import type { TestProject } from 'vitest/node';

import { startThrowawayCluster } from './cluster.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Superuser URL of the test cluster; each test file creates its own database in it. */
    pgAdminUrl: string;
  }
}

/**
 * Vitest global setup, run once per test run. Uses DATABASE_URL when it is set (CI runs a
 * postgres:16 service); otherwise starts a throwaway PostgreSQL 16 cluster and stops it at the end.
 */
export default async function setup(
  project: TestProject,
): Promise<(() => Promise<void>) | undefined> {
  const fromEnvironment = process.env.DATABASE_URL;
  if (fromEnvironment) {
    project.provide('pgAdminUrl', fromEnvironment);
    return undefined;
  }

  const cluster = await startThrowawayCluster();
  project.provide('pgAdminUrl', cluster.adminUrl);
  return cluster.stop;
}
