import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { OWN_PURCHASE } from './own-purchase';

const terms = readFileSync(
  fileURLToPath(new URL('../../../content/legal/creator.md', import.meta.url)),
  'utf8',
);

it('a purchase is the streamer’s own for as long as the Creator Terms say (T53, P28)', () => {
  const { dashboardDays, cardMonths } = OWN_PURCHASE;
  expect(terms).toContain(`the card was used on your own Orders in the last ${cardMonths} months`);
  for (const what of ['device', 'internet address']) {
    expect(terms).toContain(
      `the ${what} was used to open your Dashboard in the last ${dashboardDays} days`,
    );
  }
});
