import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { KILL_SWITCHES, STATUS_BANNER } from './switches';
import { useMigratedDatabase } from './test-helpers';

const runbook = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'docs', 'runbook.md'),
  'utf8',
);

describe('docs/runbook.md (plan 3.8)', () => {
  const db = useMigratedDatabase();

  it('names every switch the code and the database know', async () => {
    const seeded = await db.sql<
      { name: string }[]
    >`SELECT name FROM runtime_switches ORDER BY name`;
    const names = new Set([...KILL_SWITCHES, STATUS_BANNER, ...seeded.map((row) => row.name)]);
    const missing = [...names].filter((name) => !runbook.includes(`\`${name}\``));
    expect(missing).toEqual([]);
  });

  it('covers what plan 3.8 asks and fits on one page', () => {
    for (const heading of [
      '## Kill switches',
      '## Status banner',
      '## Roll back a deploy',
      '## Roll back a game release',
      '## Rotate a secret',
      '## Vendor contacts',
    ]) {
      expect(runbook).toContain(heading);
    }
    expect(runbook.split(/\s+/).length).toBeLessThanOrEqual(1000);
  });
});
