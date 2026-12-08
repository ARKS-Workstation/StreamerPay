import { terms } from '@sp/config';
import { describe, expect, it } from 'vitest';

import {
  checkDraft,
  fillSlots,
  formatShare,
  ledgerSlotValues,
  ourHostsFor,
  recipientSlotValues,
  slotKeys,
  SlotError,
  slotsIn,
  termSlotValues,
  type DraftProblemKind,
} from './slots';

const OURS = ourHostsFor('https://streamerpay.com');
/** The kinds of problem in a draft, each once. */
const kinds = (draft: string) => [
  ...new Set(checkDraft(draft, { ourHosts: OURS }).map((p) => p.kind)),
];
const found = (draft: string) => checkDraft(draft, { ourHosts: OURS }).map((p) => p.found);

describe('ledger slots (plan 11.5, T20, T32)', () => {
  it('fills the per-sale example from allocate() and the fee estimate: horror is about $7.62 a copy', () => {
    const values = termSlotValues();
    expect(fillSlots('about {{per_sale.horror}} a copy', values)).toBe('about $7.62 a copy');
    expect(
      fillSlots(
        '{{creator_share}} of each sale after sales tax and card fees: about {{ per_sale.horror }} a copy, {{per_sale_boosted.horror}} during your first {{boost_sales}} sales.',
        values,
      ),
    ).toBe(
      '30% of each sale after sales tax and card fees: about $7.62 a copy, $12.70 during your first 5 sales.',
    );
  });

  it('has a value for every slot the terms define', () => {
    const values = termSlotValues();
    expect(values).toEqual({
      creator_share: '30%',
      boost_share: '50%',
      boost_sales: '5',
      code_discount: '10%',
      first_payout_min: '$25.00',
      payout_min: '$50.00',
      'price.horror': '$29.99',
      'price_with_code.horror': '$26.99',
      'per_sale.horror': '$7.62',
      'per_sale_boosted.horror': '$12.70',
      'price.cozy': '$9.99',
      'price_with_code.cozy': '$8.99',
      'per_sale.cozy': '$2.48',
      'per_sale_boosted.cozy': '$4.14',
      'price.szr': '$12.99',
      'price_with_code.szr': '$11.69',
      'per_sale.szr': '$3.26',
      'per_sale_boosted.szr': '$5.43',
    });
    const all = { ...values, ...ledgerSlotValues({ pendingCents: 0n, salesCount: 0 }) };
    const withRecipient = { ...all, ...recipientSlotValues({ formDate: new Date('2026-03-04') }) };
    expect(Object.keys(withRecipient).sort()).toEqual(slotKeys().sort());
  });

  it('fills the ledger and recipient slots', () => {
    const values = {
      ...ledgerSlotValues({ pendingCents: 120_450n, salesCount: 3 }),
      ...recipientSlotValues({
        formDate: new Date('2026-03-04T00:00:00Z'),
        now: new Date('2026-12-08T12:00:00Z'),
      }),
    };
    expect(
      fillSlots(
        'You signed up on {{form_date}}. {{sales_count}} sales, {{pending_total}} pending.',
        values,
      ),
    ).toBe('You signed up on Mar 4. 3 sales, $1,204.50 pending.');
    expect(ledgerSlotValues({ pendingCents: -420n, salesCount: 0 }).pending_total).toBe('-$4.20');
    expect(
      recipientSlotValues({
        formDate: new Date('2025-11-30T00:00:00Z'),
        now: new Date('2026-12-08T12:00:00Z'),
      }).form_date,
    ).toBe('Nov 30, 2025');
    expect(recipientSlotValues({ formDate: null })).toEqual({});
  });

  it('never sends a half-filled message: a missing value, a malformed slot or a stray brace throws', () => {
    const values = termSlotValues();
    expect(() => fillSlots('{{pending_total}} waiting', values)).toThrow(
      new SlotError('no value for {{pending_total}}'),
    );
    expect(() => fillSlots('{{per sale}}', values)).toThrow('{{per sale}} is not a slot');
    expect(() => fillSlots('{{per_sale.horror}', values)).toThrow('stray brace');
    expect(() => fillSlots('{per_sale.horror}}', values)).toThrow('stray brace');
    expect(() => fillSlots('{{{per_sale.horror}}}', values)).toThrow('stray brace');
    // Only the values given: nothing inherited from Object.prototype.
    for (const key of ['constructor', 'tostring', 'hasownproperty', '__proto__']) {
      expect(() => fillSlots(`{{${key}}}`, {})).toThrow(SlotError);
    }
    expect(() => fillSlots('{{constructor}}', {})).toThrow('no value for {{constructor}}');
    // A value is put in as written, never read as a replacement pattern.
    expect(fillSlots('{{a}} and {{b}}', { a: '$&', b: "$1$'" })).toBe("$& and $1$'");
  });

  it('lists the slots a template uses', () => {
    expect(
      slotsIn('{{per_sale.horror}} and {{ pending_total }}, {{per_sale.horror}}, {{x y}}'),
    ).toEqual(['per_sale.horror', 'pending_total']);
  });

  it('writes shares as percentages', () => {
    expect(formatShare(3000)).toBe('30%');
    expect(formatShare(250)).toBe('2.5%');
    expect(formatShare(1005)).toBe('10.05%');
    expect(formatShare(0)).toBe('0%');
    expect(() => formatShare(-1)).toThrow(RangeError);
    expect(() => formatShare(1.5)).toThrow(RangeError);
  });
});

describe('the draft validator (plan 11.5)', () => {
  it('AT-48 A model draft containing a digit, currency sign or percent sign outside a slot, or a foreign link, is rejected', () => {
    const cases: [string, DraftProblemKind][] = [
      ['You could earn 30 on every copy.', 'digit'],
      ['You could earn $ on every copy.', 'currency_sign'],
      ['Earn € on each sale.', 'currency_sign'],
      ['Thirty-ish % of each sale.', 'percent_sign'],
      ['Sign up at https://evil.example/join today.', 'link'],
      ['Sign up at evil.example today.', 'link'],
    ];
    for (const [draft, kind] of cases) {
      expect({ draft, kinds: kinds(draft) }).toEqual({
        draft,
        kinds: expect.arrayContaining([kind]),
      });
    }
    // The same message with its figures in slots and our own link passes.
    expect(
      checkDraft(
        'You earn {{creator_share}} of each sale after sales tax and card fees, about {{per_sale.horror}} a copy. Join at https://streamerpay.com/join.',
        { ourHosts: OURS },
      ),
    ).toEqual([]);
  });

  it('finds figures in any script and form', () => {
    for (const draft of [
      'Earn ３０ a copy.', // fullwidth digits
      'Earn x² more.', // superscript
      'Earn ½ of it.', // vulgar fraction
      'Chapter Ⅻ is out.', // Roman numeral sign
      'Earn ٣٠ a copy.', // Arabic-Indic digits
      'Earn 𝟑𝟎 a copy.', // mathematical bold digits
      'Rank ① today.', // circled number
      'Tap 3️⃣ now.', // keycap
    ]) {
      expect({ draft, kinds: kinds(draft) }).toEqual({ draft, kinds: ['digit'] });
    }
    for (const draft of ['Earn ￥ more.', 'Earn £ more.', 'Earn ¢ more.', 'Earn ₿ more.']) {
      expect({ draft, kinds: kinds(draft) }).toEqual({ draft, kinds: ['currency_sign'] });
    }
    for (const draft of ['Earn ％ more.', 'Earn ٪ more.', 'Earn ‰ more.', 'Earn ﹪ more.']) {
      expect({ draft, kinds: kinds(draft) }).toEqual({ draft, kinds: ['percent_sign'] });
    }
  });

  it('finds figures written out, without catching ordinary words', () => {
    expect(found('You keep thirty percent, about seven dollars a copy.')).toEqual([
      'thirty',
      'seven',
      'percent',
      'dollars',
    ]);
    expect(kinds('Half of each sale is yours.')).toEqual(['number_word']);
    expect(kinds('Earn per cent more.')).toEqual(['money_word']);
    expect(kinds('A few bucks.')).toEqual(['money_word']);
    // Words that contain number words, and "one" and ordinals, are fine.
    expect(
      found(
        'Often, the one button you need is on behalf of your recent first stream. Listen, it is weightless attention for seven-eleven-free Europe.',
      ),
    ).toEqual(['seven', 'eleven']);
    expect(
      checkDraft('Often the one button on behalf of your recent first stream is weightless.', {
        ourHosts: OURS,
      }),
    ).toEqual([]);
  });

  it('allows https links to our own hosts and their subdomains, and mail to our own address', () => {
    for (const draft of [
      'See https://streamerpay.com/join.',
      'See https://www.streamerpay.com/join?ref=abc#top.',
      'See https://help.streamerpay.com/payouts.',
      'See streamerpay.com/help.',
      'See [the guide](https://streamerpay.com/help).',
      'Write to help@streamerpay.com or mailto:help@streamerpay.com today.',
    ]) {
      expect({ draft, problems: checkDraft(draft, { ourHosts: OURS }) }).toEqual({
        draft,
        problems: [],
      });
    }
    // www. on the origin does not narrow it.
    expect(ourHostsFor('https://www.streamerpay.com')).toEqual(['streamerpay.com']);
  });

  it('rejects every other link, however it is written', () => {
    for (const draft of [
      'See http://streamerpay.com/join.', // not https
      'See https://streamerpay.com.evil.example/join.',
      'See https://evilstreamerpay.com/join.',
      'See https://streamerpay.com@evil.example/join.',
      'See https://evil.example#streamerpay.com.',
      'See //evil.example/join.',
      'See www.evil.example.',
      'See evil.example/join.',
      'See EVIL.EXAMPLE.',
      'See evil dot com.',
      'See evil[.]com and evil(dot)com.',
      'See evil . com.',
      'See evil。com.', // ideographic full stop
      'See evil．com.', // fullwidth full stop
      'See streamerpаy.com.', // a Cyrillic a
      'See javascript:alert(document.cookie).',
      'See data:text/html;base64,PHNjcmlwdD4.',
      'See hxxps://evil.example.',
      'Write to bob@gmail.com.',
      'See ftp://files.evil.example.',
      'See <a href="https://evil.example">here</a>.',
      'See [here](https://evil.example).',
    ]) {
      expect({ draft, kinds: kinds(draft) }).toEqual({
        draft,
        kinds: expect.arrayContaining(['link']),
      });
    }
  });

  it('does not mistake ordinary prose for links', () => {
    for (const draft of [
      'Note: this works, e.g. for streams. I.e. every stream, U.S. viewers too.',
      'Thanks... see you soon. So, ready? Me too.',
      'Ps: your code is ready.',
    ]) {
      expect({ draft, problems: checkDraft(draft, { ourHosts: OURS }) }).toEqual({
        draft,
        problems: [],
      });
    }
  });

  it('accepts only known, well-formed slots', () => {
    expect(found('About {{per_sale.chess}} a copy.')).toEqual(['{{per_sale.chess}}']);
    expect(kinds('About {{per_sale}} a copy.')).toEqual(['unknown_slot']);
    expect(kinds('About {{payout}} soon.')).toEqual(['unknown_slot']);
    expect(kinds('About {{per sale}} a copy.')).toEqual(['malformed_slot']);
    expect(kinds('About {{per_sale.horror} a copy.')).toEqual(['malformed_slot']);
    expect(kinds('About {per_sale.horror}} a copy.')).toEqual(['malformed_slot']);
    // A slot is a word of its own: it cannot carry a figure's digits into the text.
    expect(kinds('About {{per_sale.horror}}0 a copy.')).toEqual(['digit']);
    // Slots for a game the terms do not have are unknown.
    expect(
      checkDraft('About {{per_sale.chess}}.', {
        ourHosts: OURS,
        terms: { ...terms, games: terms.games.map((game) => ({ ...game, slug: 'chess' })) },
      }),
    ).toEqual([]);
  });

  it('rejects characters that hide or reorder text', () => {
    for (const draft of [
      'Earn ab​out more.', // zero-width space
      'Earn ‮more.', // right-to-left override
      'Earn \u0007more.', // bell
      'Earn more.', // private use
    ]) {
      expect({ draft, kinds: kinds(draft) }).toEqual({ draft, kinds: ['hidden_character'] });
    }
    expect(checkDraft('Line one.\nLine two.\r\n\tIndented.', { ourHosts: OURS })).toEqual([
      { kind: 'number_word', found: 'two' },
    ]);
  });
});
