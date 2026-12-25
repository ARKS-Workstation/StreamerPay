import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { PROVEN_SELLER_MIN_CENTS } from './perks';

const text = readFileSync(
  fileURLToPath(new URL('../../../content/legal/creator.md', import.meta.url)),
  'utf8',
);

it('P16: a proven seller has as much as the Creator Terms say (22.3 and the table)', () => {
  const least = `$${(PROVEN_SELLER_MIN_CENTS / 100).toFixed(2)}`;
  const rule = `at least ${least} of Cleared Commission from Different Buyers`;
  expect(text).toContain(`**22.3** You count as a proven Creator when you have ${rule}.`);
  const row = text.split('\n').find((line) => line.startsWith('| Proven Creator '));
  expect(row?.toLowerCase()).toContain(rule.toLowerCase());
});
