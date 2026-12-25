import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { CHECKOUT_MINUTES } from './storefront';
import { BUYER_MIN_AGE, GAME_KEPT, SUPPORT_DAYS } from './support';

const buyerTerms = readFileSync(
  fileURLToPath(new URL('../../../content/legal/buyer.md', import.meta.url)),
  'utf8',
).split('\n');
/** The first line of a clause, or an item of its list. */
const line = (start: string) => buyerTerms.find((text) => text.startsWith(start)) ?? '';

describe('what we promise a buyer about help, their games and a checkout', () => {
  it('is what the Buyer Terms say', () => {
    expect(line('**19.4** ')).toContain(`We aim to answer within ${SUPPORT_DAYS.answer} days`);
    expect(line('**19.5** ')).toContain(`within ${SUPPORT_DAYS.complaint} days`);
    expect(line('**3.1** ')).toContain(`You must be at least ${BUYER_MIN_AGE} to place an Order`);
    expect(line('**12.6** ')).toContain(`For at least ${GAME_KEPT.years} years after you buy`);
    expect(line('**7.7** ')).toContain(`stays open for ${CHECKOUT_MINUTES} minutes`);
    const closing = buyerTerms.indexOf(line('**12.8** '));
    expect(buyerTerms.slice(closing, closing + 3).join('\n')).toContain(
      `at least ${GAME_KEPT.noticeDays} days before`,
    );
  });
});
