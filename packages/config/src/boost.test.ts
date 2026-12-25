import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { BOOST_PROMISED_BPS, terms } from './index';

const creatorTerms = readFileSync(
  fileURLToPath(new URL('../../../content/legal/creator.md', import.meta.url)),
  'utf8',
);

it('a boosted sale pays what the Creator Terms promised for good (10.1, 29.5)', () => {
  const percent = `${BOOST_PROMISED_BPS / 100n}%`;
  expect(creatorTerms).toContain(
    `Your first ${terms.boost_sales} Cleared sales from Different Buyers pay ${percent}`,
  );
  expect(creatorTerms).toContain(
    `If you have boosts left from clause 10.1, you keep them at ${percent}.`,
  );
  expect(BigInt(terms.boost_creator_bps)).toBeGreaterThanOrEqual(BOOST_PROMISED_BPS);
});
