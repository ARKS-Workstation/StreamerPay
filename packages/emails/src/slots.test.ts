import { terms } from '@sp/config';
import { describe, expect, it } from 'vitest';

import {
  fillSlots,
  formatPlaytime,
  formatShare,
  joinedSlots,
  ledgerSlotValues,
  recipientSlotValues,
  slotKeys,
  SlotError,
  slotsIn,
  termSlotValues,
} from './slots';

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
      referral_share: '5%',
      first_payout_min: '$25.00',
      first_payout_min_age_days: '30',
      first_payout_min_buyers: '3',
      payout_min: '$50.00',
      refund_window_days: '14',
      refund_max_play: '2 hours',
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

  it('never fills a slot joined to the text around it, which would make a figure of its own', () => {
    const values = {
      ...termSlotValues(),
      ...ledgerSlotValues({ pendingCents: 4200n, salesCount: 3 }),
    };
    for (const template of [
      'Your first {{boost_sales}}{{boost_sales}} sales.', // 55
      'Earn {{boost_sales}}.{{boost_sales}} times more.', // 5.5
      'Your fans: {{boost_sales}}k strong.', // 5k
      '{{boost_sales}}x your cut.', // 5x
      'Only x{{boost_sales}} more.',
      'Pending: {{pending_total}}{{boost_sales}}', // $42.005
      'You keep {{boost_sales}}{{creator_share}} of each sale.', // 530%
      'Earn a {{boost_sales}}-figure income.',
      'Earn {{creator_share}}+ of each sale.',
      'You lose -{{per_sale.horror}} a copy.',
      'Rated {{boost_sales}}/{{boost_sales}}.',
      '{{sales_count}}.evil.com',
      'evil{{sales_count}}.com',
      'my-{{sales_count}}-evil.com',
    ]) {
      expect({ template, joined: joinedSlots(template).length > 0 }).toEqual({
        template,
        joined: true,
      });
      expect(() => fillSlots(template, values)).toThrow(SlotError);
    }
    // A slot standing as a word of its own, in brackets or quotes, before punctuation or a unit.
    expect(
      fillSlots(
        '({{creator_share}}) of each sale. “{{sales_count}}” sales, {{pending_total}}! A {{refund_window_days}}-day window: {{boost_sales}}.\n{{first_payout_min}}…',
        values,
      ),
    ).toBe('(30%) of each sale. “3” sales, $42.00! A 14-day window: 5.\n$25.00…');
    expect(joinedSlots('{{sales_count}} of {{boost_sales}}')).toEqual([]);
  });

  it('offers the shared refund terms only while every game has the same', () => {
    const differing = {
      ...terms,
      games: terms.games.map((game, i) => ({ ...game, refund_window_days: 14 + i })),
    };
    expect(slotKeys(differing)).not.toContain('refund_window_days');
    expect(slotKeys(differing)).toContain('refund_max_play');
    expect(termSlotValues(differing)).not.toHaveProperty('refund_window_days');
  });

  it('writes playtime in words', () => {
    expect(formatPlaytime(120)).toBe('2 hours');
    expect(formatPlaytime(60)).toBe('1 hour');
    expect(formatPlaytime(90)).toBe('90 minutes');
    expect(() => formatPlaytime(0)).toThrow(RangeError);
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
