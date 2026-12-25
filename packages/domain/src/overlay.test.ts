import { describe, expect, it } from 'vitest';

import { overlayAlertLine, overlayCodeLead, overlayNumber } from './overlay';

describe('what the stream overlay says (plan 9.7, design 8.3)', () => {
  it('has a line for one, and one with a number for several', () => {
    const line = (kind: 'sale' | 'signup', count: number) =>
      overlayAlertLine({ kind, game: 'Horror', count });
    expect(line('sale', 1)).toEqual({ count: null, words: 'Someone just got Horror' });
    expect(line('sale', 3)).toEqual({ count: '3', words: 'people just got Horror' });
    expect(line('signup', 1)).toEqual({ count: null, words: 'New launch sign-up for Horror' });
    expect(line('signup', 1204)).toEqual({
      count: '1,204',
      words: 'new launch sign-ups for Horror',
    });
    expect([overlayCodeLead('sale'), overlayCodeLead('signup')]).toEqual(['with code', 'code']);
  });

  it('writes numbers the way the site does', () => {
    expect([0, 7, 999, 1000, 65_536, 1_000_000].map(overlayNumber)).toEqual(
      [0, 7, 999, 1000, 65_536, 1_000_000].map((value) => value.toLocaleString('en-US')),
    );
  });
});
