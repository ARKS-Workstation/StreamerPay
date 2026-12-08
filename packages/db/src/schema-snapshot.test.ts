import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { describe, expect, it } from 'vitest';

import { schemaSnapshot, type SchemaSnapshot } from './schema-snapshot.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const snapshotFile = join(root, 'packages', 'db', 'schema-snapshot.json');

describe('the schema snapshot (M0.17)', () => {
  const db = useTestDatabase();

  it(
    'matches what `pnpm db:migrate` creates in an empty database',
    async () => {
      await promisify(execFile)('pnpm', ['db:migrate'], {
        cwd: root,
        env: { ...process.env, DATABASE_URL: db.url },
      });
      const actual = await schemaSnapshot(db.sql);
      const committed = JSON.parse(await readFile(snapshotFile, 'utf8')) as SchemaSnapshot;
      // On a mismatch, run `pnpm --filter @sp/db schema:snapshot` and review the diff.
      expect(actual).toEqual(committed);
    },
    DATABASE_HOOK_TIMEOUT_MS,
  );
});
