import { ourHosts } from '@sp/config';
import { describe, expect, it } from 'vitest';

import {
  checkDraft,
  checkNudge,
  checkVariant,
  NO_SALE_DRAFTS,
  NO_SALE_SLOTS,
  noSaleValues,
  noSaleWords,
  nudgeNote,
  ownSlotsOf,
  STALL_MONEY_SLOTS,
  STALL_NEXT_DRAFT,
  STALL_SLOTS,
  STALL_SOLD_DRAFT,
  stallValues,
  stallWords,
  type StallFacts,
  type VariantText,
} from './index';
import { SAMPLE_COMPANY, SAMPLE_ORIGIN } from './samples';

/** The emails about a series that stopped, and three streams without a sale (plan 11.4, T33). */

const hosts = ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN });
const site = { origin: SAMPLE_ORIGIN, ourHosts: hosts };
const text = `Get Cozy with code KAI. I earn a commission when you buy with my code.\n${SAMPLE_ORIGIN}/games/cozy?code=KAI&s=chat`;
const signature = 'Alex';
const sold: StallFacts = {
  game: 'Horror',
  nextGame: 'Cozy 2: 100% cozier',
  sales: 3,
  cents: 2286n,
};
const unsold: StallFacts = { ...sold, sales: 0, cents: 0n };

describe('the drafts', () => {
  it('pass the check that a founder’s approval asks for', () => {
    for (const draft of [STALL_SOLD_DRAFT, STALL_NEXT_DRAFT, ...NO_SALE_DRAFTS]) {
      expect({ draft: draft.subject, problems: checkVariant(draft, { ourHosts: hosts }) }).toEqual({
        ...{ draft: draft.subject, problems: [] },
      });
    }
  });

  it('must have in them what the message gate asks for, and the look at the links', () => {
    const problems = (draft: VariantText | undefined, given: Partial<VariantText>) =>
      draft && checkVariant({ ...draft, ...given }, { ourHosts: hosts });
    const subject = 'A look at your series';
    const missing = (field: string, slot: string) => [
      { field, kind: 'missing_slot', found: `{{${slot}}}` },
    ];
    expect(problems(STALL_SOLD_DRAFT, { subject })).toEqual(missing('subject', 'series_earnings'));
    expect(problems(STALL_NEXT_DRAFT, { subject })).toEqual(missing('subject', 'next_game'));
    // In its first paragraph it is as good, and further down nobody reads it first.
    const body = 'You have {{series_earnings}} from it.\n\nMore to come?';
    expect(problems(STALL_SOLD_DRAFT, { subject, body })).toEqual([]);
    const late = 'Hi,\n\nYou have {{series_earnings}} from it.';
    expect(problems(STALL_SOLD_DRAFT, { subject, body: late })).toEqual(
      missing('subject', 'series_earnings'),
    );
    const [tip] = NO_SALE_DRAFTS;
    expect(problems(tip, { subject })).toEqual([]);
    expect(problems(tip, { body: 'Hi,\n\nA tip: pin your link in chat.' })).toEqual(
      missing('body', 'link_check'),
    );
  });

  it('have slots that no other message can use', () => {
    for (const slot of [...STALL_SLOTS, ...STALL_MONEY_SLOTS, ...NO_SALE_SLOTS]) {
      expect(checkDraft(`About {{${slot}}}`, { ourHosts: hosts })).toEqual([
        { kind: 'unknown_slot', found: `{{${slot}}}` },
      ]);
    }
    // Without a sale there is no money that a wording could speak of.
    expect(ownSlotsOf('stall_next')).toEqual(STALL_SLOTS);
    // One list for every step, what is news of a game included.
    expect(ownSlotsOf('missing_link_video')).toEqual(['title']);
    expect(ownSlotsOf('launch_code')).toEqual(['game', 'code']);
    for (const step of ['e1', 'stall', 'constructor', '__proto__']) {
      expect(ownSlotsOf(step)).toEqual([]);
    }
  });
});

describe('a series that stopped', () => {
  const words = (facts: StallFacts) =>
    stallWords(
      { ...(facts.cents > 0n ? STALL_SOLD_DRAFT : STALL_NEXT_DRAFT), signature },
      { ...facts, text },
      site,
    );

  it('leads with what it has brought them, or with the next game when that is nothing', () => {
    expect(words(sold)).toMatchObject({ leadsWith: 'money', leadSlot: 'series_earnings' });
    expect(words(unsold)).toMatchObject({ leadsWith: 'opportunity', leadSlot: 'next_game' });
    for (const facts of [sold, unsold]) {
      expect(checkNudge(words(facts), site)).toEqual({ leadFilled: true, problems: [] });
    }
    // The words for one that sold have nothing to stand on without a sale.
    const wrong = stallWords({ ...STALL_SOLD_DRAFT, signature }, { ...unsold, text }, site);
    expect(checkNudge(wrong, site).problems).toContain('unknown_slot');
  });

  it('gives sales in words, and no sum while there is none', () => {
    expect(stallValues(sold)).toMatchObject({
      ...{ game: 'Horror', next_game: 'Cozy 2: 100% cozier' },
      ...{ series_earnings: '$22.86', series_sales: '3 sales', creator_share: '30%' },
    });
    expect(stallValues({ ...sold, sales: 1, cents: 762n }).series_sales).toBe('1 sale');
    for (const slot of STALL_MONEY_SLOTS) {
      expect(Object.keys(stallValues(unsold))).not.toContain(slot);
    }
  });

  it('is laid out as a Note with the text to paste, that opens the dashboard', () => {
    const unsubscribeUrl = `${SAMPLE_ORIGIN}/unsubscribe?t=x`;
    const frame = { company: SAMPLE_COMPANY, origin: SAMPLE_ORIGIN, unsubscribeUrl };
    const note = nudgeNote(words(sold), frame);
    expect(note).toMatchObject({
      ...{ ...frame, subject: 'Your Horror series has brought you $22.86', paste: text },
      button: { label: 'Open your dashboard', href: `${SAMPLE_ORIGIN}/dashboard` },
      signature,
    });
    expect(note.paragraphs[2]).toContain('you get 30% of each sale after sales tax and card fees');
  });
});

describe('three streams without a sale', () => {
  it('says how their links are doing', () => {
    const said = (working: number) => noSaleValues({ checked: 3, working }).link_check;
    expect([0, 1, 2, 3].map(said)).toEqual([
      'We haven’t seen your link work on your last 3 streams and videos.',
      'Your link worked on 1 of your last 3 streams and videos.',
      'Your link worked on 2 of your last 3 streams and videos.',
      'Your link worked on each of your last 3 streams and videos.',
    ]);
  });

  it('passes the message gate’s check with each tip', () => {
    for (const draft of NO_SALE_DRAFTS) {
      const words = noSaleWords({ ...draft, signature }, { checked: 3, working: 1, text }, site);
      expect(words).toMatchObject({ leadsWith: 'fix', paste: text });
      expect(checkNudge(words, site)).toEqual({ leadFilled: true, problems: [] });
    }
  });
});
