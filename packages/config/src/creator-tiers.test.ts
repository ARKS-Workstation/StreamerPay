import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { FULL_TIER } from './creator-tiers';

const terms = readFileSync(
  fileURLToPath(new URL('../../../content/legal/creator.md', import.meta.url)),
  'utf8',
);

it('a full-tier channel is what the Creator Terms say it is (plan 9.2, P14)', () => {
  const { channelAgeDays, activeWithinDays } = FULL_TIER;
  expect(terms).toContain(
    `your channel is at least ${channelAgeDays} days old and has had at least one stream or video in the last ${activeWithinDays} days`,
  );
  const figure = (name: string) =>
    terms
      .split('\n')
      .find((line) => line.startsWith(`| ${name} `))
      ?.split('|')[2]
      ?.trim();
  expect(figure('Full tier, age of your channel')).toBe(`At least ${channelAgeDays} days`);
  expect(figure('Full tier, last stream or video')).toBe(`In the last ${activeWithinDays} days`);
});
