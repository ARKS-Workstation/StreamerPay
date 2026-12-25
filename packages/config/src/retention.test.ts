import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { RETENTION_DAYS, YOUTUBE_REFRESH_DAYS } from './retention';

const policy = readFileSync(
  fileURLToPath(new URL('../../../content/legal/privacy.md', import.meta.url)),
  'utf8',
);
/** The rows of the policy's tables: what the data is first, how long it is kept last. */
const rows = policy
  .split('\n')
  .filter((line) => line.startsWith('| '))
  .map((line) => line.split('|').map((cell) => cell.trim()))
  .map((cells) => ({ data: cells[1] ?? '', kept: cells.at(-2) ?? '' }));

/** What the policy says of each period: the start of the row, and the words of its last cell. */
const PROMISED: Record<keyof typeof RETENTION_DAYS, readonly (readonly [string, string])[]> = {
  visits: [['A visit through a Creator', '{} days. After that we keep totals with no IP hash']],
  crashReports: [['Crash reports: the version, platform, install ID', '{} days']],
  youTube: [
    ['Your YouTube channel: its ID, its name', 'Refreshed or deleted within {} days'],
    ['Streams and videos of our Games', 'Videos: refreshed or deleted within {} days'],
  ],
};

describe('how long things are kept (plan 10.6, P20)', () => {
  it.each(Object.entries(PROMISED))(
    'is what the Privacy Policy promises for %s',
    (name, promises) => {
      const days = RETENTION_DAYS[name as keyof typeof RETENTION_DAYS];
      for (const [data, words] of promises) {
        const found = rows.filter((row) => row.data.startsWith(data));
        expect(found).toHaveLength(1);
        expect(found[0]?.kept).toContain(words.replace('{}', String(days)));
      }
    },
  );

  it('is what the rule of the crash-logs bucket says, for everything in it', () => {
    const file = fileURLToPath(
      new URL('../../../infra/crash-logs-lifecycle.json', import.meta.url),
    );
    const { Rules } = JSON.parse(readFileSync(file, 'utf8')) as { Rules: object[] };
    expect(Rules).toEqual([
      {
        ID: expect.any(String) as string,
        Prefix: '',
        Status: 'Enabled',
        Expiration: { Days: RETENTION_DAYS.crashReports },
      },
    ]);
  });

  it('leaves YouTube more than a week to answer before its data goes', () => {
    expect(RETENTION_DAYS.youTube - YOUTUBE_REFRESH_DAYS).toBeGreaterThan(7);
  });
});
