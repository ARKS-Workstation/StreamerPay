import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { LINK_EVIDENCE } from './link-evidence';

const terms = readFileSync(
  fileURLToPath(new URL('../../../content/legal/creator.md', import.meta.url)),
  'utf8',
);

it('an address is the streamer’s for as long as the Creator Terms say (plan 10.3, 12.2)', () => {
  const { ownAddressDays } = LINK_EVIDENCE;
  expect(terms).toContain(
    `if its internet address opened your Dashboard in the last ${ownAddressDays} days`,
  );
  const figure = terms
    .split('\n')
    .find((line) => line.startsWith('| Internet address match, visits to your own link '))
    ?.split('|')[2]
    ?.trim();
  expect(figure).toBe(`Last ${ownAddressDays} days`);
});
