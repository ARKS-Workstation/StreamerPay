import { describe, expect, it } from 'vitest';

import { recapText, type RecapFacts } from './recap';

const said = (facts: Partial<RecapFacts>) =>
  recapText({
    ...{ platform: 'twitch', sales: 2, cents: 1524n, pendingCents: 1524n, heldCents: 0n, later: 0 },
    ...facts,
  });

/** The words of a recap (plan 9.10, design 7.2). */
describe('what a recap says', () => {
  it('has one friendly line while there are no sales, and no more', () => {
    const none = { sales: 0, cents: 0n, pendingCents: 0n };
    expect(said(none)).toMatchObject({
      nothing: 'No sales from this one yet. Sales can arrive for days after a stream.',
      notes: [],
    });
    expect(said({ ...none, platform: 'youtube' }).nothing).toBe(
      'No sales from this one yet. Sales can arrive for days after a video.',
    );
    // They did arrive.
    expect(said({ ...none, later: 1 })).toMatchObject({
      nothing: 'No sales by an hour after the stream.',
      notes: ['1 more sale came later, through its own link.'],
    });
  });

  it('calls it pending while all of it is, and says what is different otherwise', () => {
    expect(said({})).toEqual({ nothing: null, money: 'Pending', notes: [] });
    expect(said({ pendingCents: 762n })).toEqual({
      ...{ nothing: null, money: 'Your share', notes: ['Some of it is still pending.'] },
    });
    expect(said({ pendingCents: 0n })).toEqual({ nothing: null, money: 'Your share', notes: [] });
    expect(said({ pendingCents: 762n, heldCents: 762n, later: 3 }).notes).toEqual([
      'Some of it is on hold. Your Money page says why.',
      'Some of it is still pending.',
      '3 more sales came later, through its own link.',
    ]);
  });
});
