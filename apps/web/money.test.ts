import { balances, migrate, placeHold, type HeldReason, type SaleRow } from '@sp/db';
import { seedOrder, seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import {
  seedBoost,
  seedGivenBack,
  seedPayout,
  seedSale,
  seedTakenBack,
  type SaleToSeed,
} from '@sp/db/money-fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { copyProblems } from '@sp/ui';
import { MONEY_MASK, StreamerSafeProvider } from '@sp/ui/components';
import { formatMoney } from '@sp/ui/format';
import postgres from 'postgres';
import { createElement, Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BalanceSummary } from './dashboard-ui/balance-summary';
import { HoldList } from './dashboard-ui/hold-list';
import { InvitedMoney } from './dashboard-ui/invited-money';
import { OwnPurchases } from './dashboard-ui/own-purchases';
import { PayoutBar } from './dashboard-ui/payout-bar';
import { SaleList } from './dashboard-ui/sale-list';
import type { webSql } from './lib/db';
import {
  balanceView,
  creatorMoney,
  holdsView,
  invitedView,
  moneyFromInvited,
  ownPurchasesView,
  payoutBarView,
  saleRowView,
  seenView,
  type CreatorMoney,
  type MoneyReader,
} from './lib/money';

/** A creator's money on their dashboard (plan 5.6, 9.4; Creator Terms 13), without a browser. */

const NOW = new Date('2027-03-10T12:00:00Z');
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const DATES = { locale: 'en-US', timeZone: 'UTC', now: NOW };
/** The server's answer with streamer-safe mode off, and on. */
const OPEN: MoneyReader = { dates: DATES, hide: (value) => value };
const SAFE: MoneyReader = { dates: DATES, hide: () => null };

const CONTACT = 'hello@streamerpay.example';

/** What a page holds, tags, titles and labels too, without the numbers that draw its icons. */
const markup = (part: ReactNode) => renderToStaticMarkup(part).replace(/<svg.*?<\/svg>/gs, '');

/** The Money page's parts. `safe`: with streamer-safe mode on in the browser. */
function page(money: CreatorMoney, reader = OPEN, safe = reader === SAFE): string {
  const invited = invitedView(money, reader);
  const whose = { handle: 'maya', seen: seenView(money.seen, reader) };
  const parts: ReactNode[] = [
    createElement(BalanceSummary, { balance: balanceView(money.balances, reader), ...whose }),
    createElement(PayoutBar, { bar: payoutBarView(money, reader), ...whose }),
    createElement(HoldList, { holds: holdsView(money.balances, reader) }),
    createElement(SaleList, {
      rows: money.sales.rows.map((row) => saleRowView(row, reader)),
      label: 'Your sales',
    }),
    invited && createElement(InvitedMoney, { invited }),
    createElement(OwnPurchases, { own: ownPurchasesView(money.own, reader), contact: CONTACT }),
  ];
  const children = createElement(Fragment, null, ...parts);
  return markup(createElement(StreamerSafeProvider, { initial: safe, children }));
}

/** What it says, tag by tag. A figure that counts up is there twice: once to look at. */
const said = (html: string) =>
  html
    .replace(/<span class="sp-visually-hidden">[^<]*<\/span>/g, '')
    .replace(/<[^>]+>/g, '\n')
    .replaceAll('&#x27;', '’')
    .split(/\n+/)
    .filter((line) => line.trim() !== '');

/** The rows of the sale list, cell by cell. */
const cells = (html: string) =>
  [...(/<tbody.*?<\/tbody>/s.exec(html)?.[0] ?? '').matchAll(/<tr.*?<\/tr>/gs)].map(([row]) =>
    [...row.matchAll(/<td.*?<\/td>/gs)].map(([cell]) => said(cell).join(' ')),
  );

const SOLD: SaleRow = {
  ...{ kind: 'sale', about: 'sale', takenBackBy: null, givenBackBy: null, takenAgain: false },
  ...{ state: 'cleared', cents: 762n },
  ...{ game: { slug: 'horror', title: 'Night Shift' }, at: new Date('2027-01-12T23:30:00Z') },
  ...{ clears: null, held: null, payout: null },
};
const PAID = {
  state: 'paid',
  payout: {
    ...{ period: '2027-02-01', paidAt: new Date('2027-02-03T09:00:00Z') },
    bankReference: 'SP-2027-02-14',
  },
} as const;
const IN_PAYOUT = {
  state: 'in_payout',
  payout: { period: '2027-02-01', paidAt: null, bankReference: null },
} as const;

describe('a row of the sale list, in words', () => {
  const view = (row: Partial<SaleRow>, reader = OPEN) => saleRowView({ ...SOLD, ...row }, reader);
  const note = (row: Partial<SaleRow>) => view(row).note?.full ?? null;
  const meaning = (row: Partial<SaleRow>) => view(row).meaning.full;

  it('has the game, the day where the reader is, the state and what it brings', () => {
    expect(view({})).toEqual({
      ...{ game: SOLD.game, day: 'Jan 12', state: 'cleared', cents: 762n, note: null },
      meaning: {
        safe: 'Yours. It goes out with your next payout.',
        full: 'Yours. It goes out with your next payout.',
      },
    });
    const stockholm = { ...DATES, locale: 'en-GB', timeZone: 'Europe/Stockholm' };
    expect(view({}, { ...OPEN, dates: stockholm }).day).toBe('13 Jan');
    expect(view({ at: new Date('2026-12-31T12:00:00Z') }).day).toBe('Dec 31, 2026');
  });

  it.each<[string, Partial<SaleRow>, string | null, string]>([
    [
      'pending',
      { state: 'pending', clears: { at: new Date('2027-03-14T10:00:00Z'), windowDays: 14 } },
      'Clears on Mar 14',
      'In the 14-day refund window. Clears on Mar 14.',
    ],
    [
      'reserved',
      { state: 'reserved' },
      null,
      'Counts toward your first payout once it’s 30 days old and you have sales from 3 different buyers.',
    ],
    [
      'held',
      { state: 'held', held: { reason: 'radar_elevated', since: new Date('2027-01-26T10:00Z') } },
      'On hold since Jan 26: the card processor rated the payment as higher risk',
      'We’re running a check: the card processor rated the payment as higher risk. On hold since Jan 26. Nothing to do unless we email you.',
    ],
    ['cleared', {}, null, 'Yours. It goes out with your next payout.'],
    ['in a payout', IN_PAYOUT, 'In the Feb 1 batch', 'On its way in the Feb 1 batch.'],
    [
      'paid',
      PAID,
      'Sent on Feb 3 · Bank reference SP-2027-02-14',
      'Sent on Feb 3. Bank reference SP-2027-02-14.',
    ],
    [
      'refunded in time',
      { state: 'reversed', takenBackBy: 'refund' },
      'The buyer got a refund',
      'The buyer got a refund, so this sale was cancelled. Both lines stay here so the math adds up.',
    ],
  ])('%s: says what a creator should know (design 9.4)', (_, row, short, long) => {
    expect([note(row), meaning(row)]).toEqual([short, long]);
  });

  it('says why a sale was taken back, on its own row and on the one that takes it back', () => {
    const back = { state: 'reversed', cents: -762n } as const;
    for (const [why, short, long] of [
      ['refund', 'The buyer got a refund', /^The buyer got a refund, so this sale was cancelled\./],
      [
        'dispute_withdrawn',
        'The buyer disputed the payment',
        /^The buyer disputed the payment, so/,
      ],
      // In the words that the terms promise (8.3).
      ['reattribution', 'Self purchase', /^This counts as your own purchase, and those pay no/],
      // A founder found that it was no real sale; why is in the notice about it (8.6).
      ['correction', 'We corrected this sale', /^We looked at this sale again, and it earns no/],
    ] as const) {
      for (const row of [
        { ...back, kind: why },
        { state: 'reversed', takenBackBy: why } as const,
      ]) {
        expect([note(row), meaning(row)]).toEqual([short, expect.stringMatching(long)]);
      }
      const boost = { state: 'reversed', kind: 'boost', about: 'boost', takenBackBy: why } as const;
      expect(note(boost)).toBe(`Launch boost · ${short}`);
    }
    // Or that one of them counts after all.
    expect(note({ kind: 'correction' })).toBe('We corrected this sale');
    expect(meaning({ kind: 'correction' })).toBe('Yours. It goes out with your next payout.');
    for (const [why, words] of [
      ['refund_failed', 'The refund didn’t go through, so this sale counts again'],
      ['dispute_reinstated', 'We won the dispute, so this sale counts again'],
    ] as const) {
      expect(note({ kind: why })).toBe(words);
      expect(meaning({ kind: why })).toBe('Yours. It goes out with your next payout.');
      // Taken back once more after that.
      expect(meaning({ kind: why, state: 'reversed' })).toMatch(
        /^This sale was cancelled in the end/,
      );
    }
  });

  it('says of a sale that was paid out, disputed and won that it still counts', () => {
    // The sale itself is paid. These two came after that, and together they are nothing.
    for (const [taken, given, short, long] of [
      ['refund', 'refund_failed', 'The buyer got a refund', 'The refund didn’t go through'],
      [
        ...(['dispute_withdrawn', 'dispute_reinstated'] as const),
        ...(['The buyer disputed the payment', 'We won the dispute'] as const),
      ],
    ] as const) {
      const pair = { state: 'reversed', givenBackBy: given } as const;
      const off = view({ ...pair, kind: taken, cents: -762n });
      const on = view({ ...pair, kind: given });
      expect([off.note?.full, on.note?.full]).toEqual([
        short,
        `${long}, so this sale counts again`,
      ]);
      const words = `${long}, so this sale still counts. Both lines stay here so the math adds up.`;
      for (const row of [off, on]) expect(row.meaning).toEqual({ safe: words, full: words });
      expect(copyProblems(words)).toEqual([]);
      // Refunded or disputed for good after that, it does not count, whatever these two say of the past.
      const since = [taken, given].map((kind) => view({ ...pair, kind, takenAgain: true }));
      const gone = 'This sale was cancelled in the end. Every line stays here so the math adds up.';
      for (const row of since) expect(row.meaning).toEqual({ safe: gone, full: gone });
    }
  });

  it('claims no event for a sale that was only entered anew', () => {
    // As when an inviter's payout did arrive after all, and the company bears their share (36.26).
    const anew = { kind: 'entered_anew', state: 'reversed' } as const;
    const said = 'Cancels a reversal that we entered again';
    expect(copyProblems(said)).toEqual([]);
    for (const row of [
      anew,
      { ...anew, givenBackBy: 'dispute_reinstated', takenAgain: true },
    ] as const) {
      expect([note(row), meaning(row)]).toEqual([
        ...[said, 'This sale was cancelled in the end. Every line stays here so the math adds up.'],
      ]);
    }
  });

  it('says of a pending refund why, and not that it clears', () => {
    // It was followed by one of the two rows above, so the sale is on its way again.
    const clears = { at: new Date('2027-03-14T10:00:00Z'), windowDays: 14 };
    const refund = { kind: 'refund', cents: -762n, state: 'pending', clears } as const;
    expect(note(refund)).toBe('The buyer got a refund');
    expect(note({ ...refund, kind: 'refund_failed', cents: 762n })).toMatch(/ · Clears on Mar 14$/);
  });

  it('says of a refund after the payout that it comes off what is next, never from the bank', () => {
    const refund = { kind: 'refund', cents: -762n } as const;
    expect([note(refund), meaning(refund)]).toEqual([
      'The buyer got a refund · Comes off your next payout',
      'It comes off your next payout. We never take money from your bank.',
    ]);
    expect([note({ ...refund, ...IN_PAYOUT }), meaning({ ...refund, ...IN_PAYOUT })]).toEqual([
      'The buyer got a refund · Taken off the Feb 1 batch',
      'Taken off the Feb 1 batch.',
    ]);
    expect([note({ ...refund, ...PAID }), meaning({ ...refund, ...PAID })]).toEqual([
      'The buyer got a refund · Taken off what we sent on Feb 3',
      'Taken off what we sent on Feb 3.',
    ]);
  });

  it('names a batch by its month wherever the reader is', () => {
    const far = { ...DATES, timeZone: 'Pacific/Pago_Pago' };
    expect(view(IN_PAYOUT, { ...OPEN, dates: far }).note?.full).toBe('In the Feb 1 batch');
  });

  it('says less to a creator’s viewers (design 8.1)', () => {
    const { note: reference, meaning: sent } = view(PAID, SAFE);
    expect([reference, sent]).toEqual([
      { safe: 'Sent on Feb 3', full: null },
      { safe: 'Sent on Feb 3.', full: null },
    ]);
    const held = { reason: 'sanctions_match', since: new Date('2027-01-26T10:00Z') } as const;
    const onHold = view({ state: 'held', held }, SAFE);
    expect([onHold.note, onHold.meaning]).toEqual([
      { safe: 'On hold since Jan 26', full: null },
      {
        safe: 'We’re running a check. On hold since Jan 26. Nothing to do unless we email you.',
        full: null,
      },
    ]);
    const own = { kind: 'reattribution', state: 'reversed', cents: -762n } as const;
    expect(view(own, SAFE)).toMatchObject({ note: { safe: 'Taken back' }, cents: null });
    expect(view(own, SAFE).meaning.safe).not.toMatch(/purchase/);
    // The same words are there for the browser to use, should the mode be turned on in an open page.
    expect(view(own).note).toEqual({ safe: 'Taken back', full: 'Self purchase' });
  });
});

const REASONS = [
  ...['radar_elevated', 'partial_refund', 'partial_dispute', 'refund_pending', 'stolen_card'],
  ...['fraud_review', 'dispute_rate', 'bank_change', 'details_check', 'sanctions_match'],
  ...['tax_information', 'suspension', 'referral_check'],
] as HeldReason[];

/** Nothing sold, nothing to have. */
const NOTHING: CreatorMoney = {
  balances: {
    ...{ pendingCents: 0n, clearedCents: 0n, heldCents: 0n, reservedCents: 0n },
    ...{ inPayoutCents: 0n, paidCents: 0n, reversedCents: 0n },
    ...{ holds: [], firstPayout: { buyers: 0, byHand: false }, shares: null },
  },
  progress: {
    ...{ minimumCents: 2500n, clearedCents: 0n, pendingCents: 0n, sells: null },
    ...{ first: { buyers: 0, byHand: false, oldEnoughOn: null }, onHold: false },
    ...{ nextBatch: new Date('2027-04-01T00:00:00Z'), batch: null, payTo: 'nowhere' },
  },
  sales: { rows: [], more: false },
  invited: { signedUp: 0, active: 0 },
  own: [],
  recap: null,
  seen: { clearedCents: null, pendingCents: null, reservedCents: null, bar: null },
};
const with_ = (some: Partial<CreatorMoney['balances']>, more: Partial<CreatorMoney> = {}) => ({
  ...NOTHING,
  ...more,
  balances: { ...NOTHING.balances, ...some },
});

describe('the balance summary', () => {
  it('is all $0.00 for a creator without a sale, with what the first payout waits for', () => {
    expect(said(page(NOTHING)).slice(0, 11)).toEqual([
      ...['$0.00', 'Cleared, ready for your next payout'],
      ...['Pending', '$0.00', 'In the refund window.'],
      ...['Held', '$0.00', 'Waits for a check.'],
      ...['Reserved', '$0.00'],
      'Counts toward your first payout once it’s 30 days old and you have sales from 3 different buyers.',
    ]);
  });

  it('has no reserved money once a payout was made, and what was sent', () => {
    expect(page(NOTHING)).not.toContain('data-sent');
    const lines = said(page(with_({ firstPayout: null, inPayoutCents: 1200n, paidCents: 4530n })));
    expect(lines).not.toContain('Reserved');
    expect(lines.slice(8, 14)).toEqual([
      ...['In payout', '$12.00', 'On its way to your bank'],
      ...['Paid', '$45.30', 'Sent to your bank so far'],
    ]);
  });

  it('keeps every amount back in streamer-safe mode, and says of what it is', () => {
    const { balances: all } = with_({
      ...{ clearedCents: 1n, pendingCents: 2n, heldCents: 3n, reservedCents: 4n },
      ...{ inPayoutCents: 5n, paidCents: 6n },
      holds: [{ reason: 'suspension', since: NOW, cents: 3n }],
    });
    const view = balanceView(all, SAFE);
    expect(view.waiting.map(({ state, cents }) => [state, cents])).toEqual([
      ['pending', null],
      ['held', null],
      ['reserved', null],
    ]);
    expect(view).toMatchObject({
      clearedCents: null,
      sent: [
        { state: 'in_payout', cents: null },
        { state: 'paid', cents: null },
      ],
    });
    expect(holdsView(all, SAFE)).toBeNull();
    // What they last saw is an amount as well. How full the bar was is none.
    const seen = {
      ...{ clearedCents: 7n, pendingCents: 0n, reservedCents: null },
      bar: { cleared: 30, total: 73 },
    };
    expect(seenView(seen, OPEN)).toEqual(seen);
    expect(seenView(seen, SAFE)).toEqual({ ...NOTHING.seen, bar: { cleared: 30, total: 73 } });
  });

  it('explains a balance below zero, and calls nothing ready then', () => {
    const [figure, why, next] = said(page(with_({ clearedCents: -762n })));
    expect([figure, why, next]).toEqual([
      '−$7.62',
      'Your balance is below zero after a refund on a sale we’d already paid you for. We’ll take it out of your next earnings. We never take money from your bank.',
      'Pending',
    ]);
  });

  it('says of all that is on hold how much, since when and why (Creator Terms 27.3)', () => {
    const since = new Date('2027-01-26T10:00:00Z');
    const holds = REASONS.map((reason, at) => ({
      ...{ reason, cents: BigInt(100 + at) },
      since: reason === 'referral_check' ? null : since,
    }));
    const html = page(with_({ heldCents: 1045n, holds }));
    const list = said(/data-holds.*/s.exec(html)?.[0] ?? '');
    expect(list.slice(1, 6)).toEqual([
      ...['On hold', '$1.00'],
      'On hold since Jan 26: the card processor rated the payment as higher risk.',
      '$1.01',
      'On hold since Jan 26: part of the payment was refunded.',
    ]);
    expect(list).toContain(
      'On hold since Jan 26: more than 1% of your sales in the last 90 days were disputed, and at least 3 of them.',
    );
    // That one tells of somebody else's sale: it has no day.
    expect(list).toContain(
      'On hold: we’re checking that you and a streamer you invited are two different people.',
    );
    // Every reason has its own words.
    expect(new Set(list.filter((line) => line.startsWith('On hold '))).size).toBe(
      REASONS.length - 1,
    );
    expect(list.filter((line) => line.startsWith('On hold:'))).toHaveLength(1);
    for (const reason of REASONS) expect(html).not.toContain(reason);
  });

  it('keeps to the voice of the site', () => {
    const texts = said(
      page(
        with_(
          {
            ...{ clearedCents: -1n, inPayoutCents: 1n, paidCents: 1n },
            holds: REASONS.map((reason) => ({ reason, since: NOW, cents: 1n })),
          },
          {
            invited: { signedUp: 2, active: 1 },
            own: [{ game: SOLD.game, paidAt: NOW }],
          },
        ),
      ),
    );
    expect(texts.length).toBeGreaterThan(30);
    for (const text of texts) {
      expect(copyProblems(text), text).toEqual([]);
      expect(text).not.toMatch(/\b(recruit|team|downline|network|entitlement|attribution)/i);
    }
  });
});

describe('the payout bar (plan 9.10)', () => {
  const progress: CreatorMoney['progress'] = {
    ...NOTHING.progress,
    ...{ clearedCents: 762n, pendingCents: 1078n },
    sells: { title: 'Night Shift', sales: 2, cents: 1524n },
    first: { buyers: 2, byHand: false, oldEnoughOn: new Date('2027-03-25T23:30:00Z') },
    payTo: 'their bank',
  };
  const with$ = (some: Partial<CreatorMoney['progress']>, heldCents = 0n) =>
    with_({ heldCents }, { progress: { ...progress, ...some } });
  const bar = (money: CreatorMoney, reader = OPEN, safe?: boolean) =>
    /data-payout-bar.*?<\/div>(?=<(?:table|section))/s.exec(page(money, reader, safe))?.[0] ?? '';
  const words = (html: string) => said(html).slice(1);

  it('says how much there is of how much, and what it waits for', () => {
    expect(words(bar(with$({})))).toEqual([
      '1 more Night Shift sale to your payout',
      '$18.40',
      ' of $25.00 · 2 of 3 different buyers · oldest sale turns 30 days on Mar 25',
    ]);
    const later = { minimumCents: 5000n, first: null, clearedCents: 2000n, pendingCents: 0n };
    expect(words(bar(with$(later)))).toEqual([
      ...['4 more Night Shift sales to your payout', '$20.00'],
      ' of $50.00 · next batch Apr 1',
    ]);
    // A batch is on a day of the calendar, and a sale at a moment.
    const far = { ...DATES, timeZone: 'Asia/Tokyo' };
    expect(payoutBarView(with$({}), { ...OPEN, dates: far }).facts[2]).toMatch(/Mar 26$/);
    const west = { ...DATES, timeZone: 'Pacific/Pago_Pago' };
    expect(payoutBarView(with$(later), { ...OPEN, dates: west }).facts[1]).toMatch(/Apr 1$/);
  });

  it('draws what the words say: how much has cleared, how much with what is pending', () => {
    const widths = (html: string) =>
      [...html.matchAll(/<rect[^>]*width="([\d.]+%)"[^>]*data-bar="(\w+)"/g)].map(
        ([, width, part]) => [part, width],
      );
    const mark = (html: string) => /<rect x="([\d.]+%)"[^>]*data-bar="mark"/.exec(html)?.[1];
    const drawn = (some: Partial<CreatorMoney['progress']>) => {
      const html = renderToStaticMarkup(
        createElement(PayoutBar, {
          ...{ bar: payoutBarView(with$(some), OPEN), handle: 'maya', seen: NOTHING.seen },
        }),
      );
      return [...widths(html), ['mark', mark(html)]];
    };
    expect(drawn({})).toEqual([
      ...[
        ['pending', '73%'],
        ['cleared', '30%'],
      ],
      ['mark', '100%'],
    ]);
    // Beyond what a payout takes, the mark says where that was.
    expect(drawn({ clearedCents: 2500n, pendingCents: 1250n })).toEqual([
      ...[
        ['pending', '100%'],
        ['cleared', '66.7%'],
      ],
      ['mark', '66.7%'],
    ]);
    expect(drawn({ clearedCents: 0n, pendingCents: 0n })).toEqual([['mark', '100%']]);
    expect(drawn({ clearedCents: -762n, pendingCents: 0n })).toEqual([['mark', '100%']]);
    expect(drawn({ clearedCents: 1250n, pendingCents: 0n })).toEqual([
      ...[['cleared', '50%']],
      ['mark', '100%'],
    ]);
  });

  it('says what is on hold, and asks for bank details once there is money', () => {
    const held = bar(with$({}, 248n));
    expect(words(held).slice(-3)).toEqual(['$2.48', ' is on hold. ', 'See why']);
    expect(held).toContain('href="/dashboard/money#on-hold"');
    expect(bar(with$({}))).not.toContain('on hold');

    const nowhere = bar(with$({ payTo: 'nowhere' }));
    expect(words(nowhere).at(-1)).toBe('Add bank details');
    expect(nowhere).toContain('href="/dashboard/settings/payout-details"');
    for (const some of [
      ...[{ payTo: 'being checked' }, { payTo: 'their bank' }],
      { payTo: 'nowhere', clearedCents: 0n, pendingCents: 0n },
    ] as const) {
      expect(bar(with$(some))).not.toContain('Add bank details');
    }
    // Their bank sent a payout back, which is between them and us.
    const back = with$({ payTo: 'sent back' });
    expect(words(bar(back)).slice(-2)).toEqual([
      ...['Your bank sent a payout back.', 'Check your bank details'],
    ]);
    for (const html of [bar(back, SAFE), bar(back, OPEN, true)]) {
      expect(html).not.toMatch(/sent a payout back|bank details/);
    }
    // Below zero there is nothing to send, nor to show as theirs.
    const below = bar(with$({ payTo: 'nowhere', clearedCents: -762n, pendingCents: 0n }));
    expect(below).not.toContain('Add bank details');
    expect(words(below)[1]).toBe('$0.00');
  });

  it('keeps its words and hides its amounts in streamer-safe mode (design 8.1)', () => {
    const money = with$({}, 248n);
    for (const html of [bar(money, SAFE), bar(money, OPEN, true)]) {
      expect(words(html)).toEqual([
        '1 more Night Shift sale to your payout',
        MONEY_MASK,
        ' of $25.00 · 2 of 3 different buyers · oldest sale turns 30 days on Mar 25',
        ...[MONEY_MASK, ' is on hold. ', 'See why'],
      ]);
    }
    expect(payoutBarView(money, SAFE)).toMatchObject({ cents: null, held: { cents: null } });
    // Hidden and not there are two things.
    expect(payoutBarView(with$({}), SAFE).held).toBeNull();
  });
});

describe('what the streamers they invited bring them (Creator Terms 36.18)', () => {
  const shares = { ...with_({}).balances, asOf: null };
  const part = (html: string) => said(/data-invited.*/s.exec(html)?.[0] ?? '').slice(1);

  it('is not there before anybody has signed up', () => {
    expect(page(NOTHING)).not.toContain('data-invited');
  });

  it('is how many there are and one total by state, only what there is', () => {
    const some = { ...shares, pendingCents: 127n, clearedCents: 254n, reversedCents: 41n };
    const money = with_({ shares: some }, { invited: { signedUp: 1204, active: 2 } });
    expect(part(page(money))).toEqual([
      ...['Signed up', '1,204', 'Active', '2'],
      ...['Pending', '$1.27', 'Cleared', '$2.54', 'Reversed', '$0.41'],
      'What they bring you is one total, never per streamer. While only one of them has sales, it moves once a month, when we prepare the payouts.',
    ]);
  });

  it('says the same whether nobody has sales or one has some that do not show yet', () => {
    const invited = { signedUp: 1, active: 1 };
    expect(part(page(with_({}, { invited })))).toEqual([
      ...['Signed up', '1', 'Active', '1'],
      'What they bring you is one total, never per streamer. While only one of them has sales, it moves once a month, when we prepare the payouts.',
    ]);
  });

  it('says of which day the total is while it moves once a month', () => {
    const frozen = { ...shares, reservedCents: 127n, asOf: new Date('2027-03-01T08:00:00Z') };
    const money = with_({ shares: frozen }, { invited: { signedUp: 1, active: 1 } });
    expect(part(page(money)).at(-1)).toMatch(/This is how it stood on Mar 1\.$/);
  });
});

describe('the orders that count as their own (Creator Terms 13.1)', () => {
  const cozy = { slug: 'cozy', title: 'Tiny Lanterns' };
  const own = [
    { game: cozy, paidAt: new Date('2027-02-28T23:30:00Z') },
    { game: SOLD.game, paidAt: new Date('2027-02-28T22:00:00Z') },
    { game: cozy, paidAt: new Date('2027-02-01T10:00:00Z') },
    { game: cozy, paidAt: new Date('2027-01-31T10:00:00Z') },
  ];

  it('are counted by game and month, a month as the reader has it', () => {
    const counts = (dates = DATES) =>
      ownPurchasesView(own, { ...OPEN, dates })?.map(({ game, month, orders }) => [
        ...[game.slug, month, orders],
      ]);
    expect(counts()).toEqual([
      ['cozy', 'February 2027', 2],
      ['horror', 'February 2027', 1],
      ['cozy', 'January 2027', 1],
    ]);
    expect(counts({ ...DATES, timeZone: 'Asia/Tokyo' })).toEqual([
      ['cozy', 'March 2027', 1],
      ['horror', 'March 2027', 1],
      ['cozy', 'February 2027', 1],
      ['cozy', 'January 2027', 1],
    ]);
  });

  it('are on the page with where to object, and only while there are any', () => {
    const lines = said(page({ ...NOTHING, own }));
    expect(lines.slice(lines.indexOf('Your own purchases'))).toEqual([
      'Your own purchases',
      'These orders with your code count as your own, and your own pay no commission. If one of them wasn’t yours, write to ',
      CONTACT,
      ' and a person looks at it again.',
      ...['Tiny Lanterns', 'February 2027', '2 orders'],
      ...['Night Shift', 'February 2027', '1 order'],
      ...['Tiny Lanterns', 'January 2027', '1 order'],
    ]);
    expect(page(NOTHING)).not.toContain('Your own purchases');
    // Between us and them: not even that there are any.
    expect(page({ ...NOTHING, own }, SAFE)).not.toMatch(/purchase|Tiny Lanterns/);
  });
});

describe('with the real books', () => {
  const db = useTestDatabase();
  let app: ReturnType<typeof webSql>;
  let made = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const streamer = (invitedBy?: SeededStreamer) =>
    seedStreamer(db.sql, `money_${(made += 1)}`, invitedBy ? { invitedBy } : {});
  const sale = (by: SeededStreamer, paidDaysAgo: number, order: Partial<SaleToSeed> = {}) =>
    seedSale(db.sql, { code: by.code, at: daysAgo(paidDaysAgo), ...order });
  const read = ({ creatorId }: SeededStreamer, part = { limit: 50 }) =>
    creatorMoney(creatorId, part, { sql: app, now: NOW });

  it('plan 5.4: shows what each game brings to the cent, and the launch boost beside it', async () => {
    const maya = await streamer();
    const first = await sale(maya, 20);
    await seedBoost(db.sql, first);
    await sale(maya, 3, { game: 'cozy' });
    await sale(maya, 2, { game: 'szr' });
    const html = page(await read(maya));
    expect(cells(html)).toEqual([
      ['SZR racing', 'Mar 8', 'Pending', '$3.26', 'Clears on Mar 22'],
      ['Cozy platformer', 'Mar 7', 'Pending', '$2.48', 'Clears on Mar 21'],
      ['Horror game', 'Mar 4', 'Reserved', '$5.08', 'Launch boost'],
      ['Horror game', 'Feb 18', 'Reserved', '$7.62', ''],
    ]);
    expect(said(html).slice(0, 10)).toEqual([
      ...['$0.00', 'Cleared, ready for your next payout'],
      ...['Pending', '$5.74', 'In the refund window.', 'Held', '$0.00', 'Waits for a check.'],
      ...['Reserved', '$12.70'],
    ]);
  });

  /** A creator with a line in every state, shares in others' sales, and a purchase of their own. */
  async function everything() {
    const maya = await streamer();
    const paid = [];
    for (const day of [80, 81, 82, 83]) paid.push(await sale(maya, day));
    const [creatorId, order] = [maya.creatorId, (made % 9) + 1];
    await seedPayout(db.sql, {
      ...{ creatorId, period: `2027-0${order}-01`, at: daysAgo(45), bankReference: 'SP-77-SECRET' },
    });
    await sale(maya, 44, { game: 'szr' });
    await seedPayout(db.sql, {
      ...{ creatorId, period: `2028-0${order}-01`, at: daysAgo(9), to: 'approved' },
    });
    if (paid[0]) await seedTakenBack(db.sql, paid[0], 'refund', daysAgo(5));
    const buyer = { email: `reveal.me.4711.${made}@buyer.test` };
    const held = await sale(maya, 30, { buyer, taxCents: 216n });
    await db.sql.begin((tx) =>
      placeHold(
        tx,
        { orderId: held.orderId },
        { reason: 'partial_dispute', actor: 'system:test', now: daysAgo(4) },
      ),
    );
    await seedBoost(db.sql, await sale(maya, 21, { game: 'cozy' }));
    const back = await sale(maya, 12);
    const taken = await seedTakenBack(db.sql, back, 'refund', daysAgo(11));
    await seedGivenBack(db.sql, back, 'refund_failed', taken, daysAgo(8));
    const own = await sale(maya, 19);
    await seedTakenBack(db.sql, own, 'reattribution', daysAgo(3));
    await seedOrder(db.sql, {
      ...{ code: maya.code, attribution: 'self_purchase', at: daysAgo(60), game: 'szr' },
    });
    for (const day of [25, 6]) await sale(await streamer(maya), day);
    return { maya, orders: [held, back, own, ...paid] };
  }

  it('AT-36: has nothing about who bought, for how much, or when to the minute', async () => {
    const { maya, orders } = await everything();
    const money = await read(maya);
    expect(new Set(money.sales.rows.map(({ state }) => state))).toEqual(
      new Set(['paid', 'in_payout', 'cleared', 'held', 'pending', 'reversed']),
    );
    const ids = await db.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE account_id = ${maya.creatorId}
    `;
    const secrets = [
      ...['reveal', 'buyer.test', '4711', maya.creatorId, maya.userId],
      ...orders.flatMap(({ orderId, buyerUserId }) => [orderId, buyerUserId]),
      ...ids.map(({ id }) => id),
      // The price, what the buyer was charged, the tax, the card fee, and what was left of it.
      ...['26.99', '29.15', '2.16', '1.59', '25.40', '2699', '2915', '2540'],
    ];
    // What the server sends to the browser is the view, and what is made of it.
    for (const reader of [OPEN, SAFE]) {
      const sent = [
        ...money.sales.rows.map((row) => saleRowView(row, reader)),
        ...[balanceView(money.balances, reader), holdsView(money.balances, reader)],
        ...[payoutBarView(money, reader), invitedView(money, reader)],
        ownPurchasesView(money.own, reader),
      ];
      const text = JSON.stringify(sent, (_, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
      );
      for (const out of [text, page(money, reader)]) {
        for (const secret of secrets) expect(out).not.toContain(secret);
        expect(out).not.toMatch(/\d\d:\d\d|T\d\d|[\dT]Z\b|card_|ch_|pi_/);
      }
    }
  });

  it('shows no amount in streamer-safe mode, in no text, title or label (design 8.1)', async () => {
    const { maya } = await everything();
    const money = await read(maya);
    // Nor in what the server sends to be masked: there is no amount in it at all, and no reason.
    const sent = JSON.stringify(
      [
        ...money.sales.rows.map((row) => saleRowView(row, SAFE)),
        ...[balanceView(money.balances, SAFE), holdsView(money.balances, SAFE)],
        ...[payoutBarView(money, SAFE), invitedView(money, SAFE)],
        ownPurchasesView(money.own, SAFE),
      ],
      (_, value: unknown) => (typeof value === 'bigint' ? `an amount: ${value}` : value),
    );
    expect(sent).not.toMatch(/an amount|part of the payment|SP-77|[Pp]urchase|"month"/);
    // What a payout takes is the same for everybody.
    const [open, safe] = [page(money), page(money, SAFE).replace('of $50.00', '')];
    const amounts = new Set(open.match(/\$[\d,]+\.\d\d/g));
    expect(amounts.size).toBeGreaterThan(8);
    expect(safe).not.toMatch(/\$\s?\d|\d\.\d\d|SP-77/);
    for (const { cents } of money.sales.rows) {
      const plain = cents < 0n ? -cents : cents;
      expect(safe).not.toMatch(new RegExp(`(?<!\\d)${plain}(?!\\d)`));
    }
    // Every figure has its mask, and what is no amount stays.
    const masks = (html: string) => html.split(MONEY_MASK).length - 1;
    expect(masks(safe)).toBe(open.split('data-money=').length - 1 - money.balances.holds.length);
    expect(cells(safe).map(([game, day, state]) => [game, day, state])).toEqual(
      cells(open).map(([game, day, state]) => [game, day, state]),
    );
    // Turned on in an open page, before the server has answered: the same.
    const inPage = page(money, OPEN, true).replace('of $50.00', '');
    expect(inPage).not.toMatch(/\$\s?\d|\d\.\d\d|SP-77|part of the payment|purchase/);
  });

  it('shows the ledger’s own figures: page, `balances()` and the lines agree to the cent', async () => {
    const { maya } = await everything();
    const money = await read(maya);
    const truth = await balances(db.sql, maya.creatorId, NOW);
    const [account] = await db.sql<{ cents: string }[]>`
      SELECT sum(amount_cents)::text AS cents FROM ledger_entries
      WHERE account_type = 'creator' AND account_id = ${maya.creatorId}
    `;
    const html = page(money);
    const figure = (name: string) =>
      said(
        new RegExp(`data-(?:waiting|sent)="${name}".*?</(?:div|li)>`, 's').exec(html)?.[0] ?? '',
      )[2];
    const { clearedCents, pendingCents, heldCents, inPayoutCents, paidCents } = truth;
    expect({
      ...{ cleared: said(html)[0], pending: figure('pending'), held: figure('held') },
      ...{ inPayout: figure('in_payout'), paid: figure('paid') },
    }).toEqual({
      ...{ cleared: formatMoney(clearedCents), pending: formatMoney(pendingCents) },
      ...{ held: formatMoney(heldCents), inPayout: formatMoney(inPayoutCents) },
      paid: formatMoney(paidCents),
    });
    // The states come to what the ledger has for them, and so do the rows with their shares.
    const total = clearedCents + pendingCents + heldCents + inPayoutCents + paidCents;
    expect(total).toBe(BigInt(account?.cents ?? '0'));
    const rows = money.sales.rows.reduce((sum, { cents }) => sum + cents, 0n);
    const { shares } = money.balances;
    expect(shares).toMatchObject({ asOf: null, pendingCents: 127n, heldCents: 127n });
    expect(rows + 254n).toBe(total);
  });

  it('sees one state of the books, whatever is posted while it reads, and writes nothing', async () => {
    const maya = await streamer();
    await sale(maya, 3);
    let readOnly = '';
    const during = {
      begin: (options: string, body: (tx: postgres.TransactionSql) => Promise<unknown>) =>
        app.begin(options, async (tx) => {
          const [mode] = await tx<{ on: string }[]>`
            SELECT current_setting('transaction_read_only') AS on FROM creators LIMIT 1
          `;
          readOnly = mode?.on ?? '';
          await sale(maya, 1);
          return body(tx);
        }),
    } as unknown as postgres.Sql;
    const money = await creatorMoney(maya.creatorId, { limit: 50 }, { sql: during, now: NOW });
    expect(readOnly).toBe('on');
    expect(money.balances.pendingCents).toBe(762n);
    expect(money.sales.rows).toHaveLength(1);
    expect((await read(maya)).balances.pendingCents).toBe(1524n);
  });

  it('gives a page of rows at a time', async () => {
    const maya = await streamer();
    for (const day of [1, 2, 3]) await sale(maya, day);
    const all = (await read(maya)).sales;
    expect(all).toMatchObject({ more: false });
    const second = await creatorMoney(
      maya.creatorId,
      { skip: 1, limit: 1 },
      { sql: app, now: NOW },
    );
    expect(second.sales).toEqual({ rows: all.rows.slice(1, 2), more: true });
  });

  it('gives the invite card the same total as the Money page', async () => {
    const { maya } = await everything();
    const card = await moneyFromInvited(maya.creatorId, { sql: app, now: NOW });
    const money = await read(maya);
    expect(invitedView(card, OPEN)).toEqual(invitedView(money, OPEN));
    expect(invitedView(card, OPEN)).toMatchObject({
      ...{ signedUp: 2, active: 0, asOf: null },
      amounts: [
        { state: 'pending', cents: 127n },
        { state: 'held', cents: 127n },
      ],
    });
  });
});
