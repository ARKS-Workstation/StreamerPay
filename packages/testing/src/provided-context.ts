/**
 * Values the Vitest global setup provides to every test file. Imported by both sides so the
 * type is known wherever `@sp/testing` is compiled.
 */
declare module 'vitest' {
  export interface ProvidedContext {
    /** Superuser URL of the test cluster; each test file creates its own database in it. */
    pgAdminUrl: string;
  }
}

export {};
