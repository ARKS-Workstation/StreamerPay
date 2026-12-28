import { formatShare, NOTICE_DAYS, ourHosts, terms } from '@sp/config';
import { copyProblems } from '@sp/ui';
import { describe, expect, it } from 'vitest';

import {
  codeMovedNotice,
  codeReceivedNotice,
  nameSales,
  referralGivenNotice,
  referralReleasedNotice,
  referralTakenNotice,
  referralVoidedNotice,
  salesCreditedNotice,
  salesTakenBackNotice,
  type CodeMoved,
  type NoSale,
  type OnePerson,
} from './correction-notices';
import { checkDraft } from './draft-check';

const origin = 'https://streamerpay.example';
const SIGNS: OnePerson[] = [
  ...([
    'bank_account',
    'card',
    'bank_account_alike',
    'payout_name',
    'device',
    'ip',
    'told',
  ] as const),
];
const BOTH = [true, false];

const moved = (more: Partial<CodeMoved> = {}) =>
  codeMovedNotice({ was: 'MAYA', code: 'T48213', isNew: true, works: true, origin, ...more });

/** Decisions that take something from them, and what they only have to know. */
const decided = [
  ...BOTH.flatMap((isNew) => BOTH.map((works) => moved({ isNew, works }))),
  referralTakenNotice({ origin }),
  ...SIGNS.filter((by) => by !== 'told').map((by) => referralVoidedNotice({ by, origin })),
];
const told = [
  codeReceivedNotice({ code: 'MAYA' }),
  referralGivenNotice(),
  referralVoidedNotice({ by: 'told', origin }),
];
/** All that somebody had asked for: nothing to object to, and no mistake to report. */
const released = referralReleasedNotice({ common: ['payout name', 'device', 'internet address'] });

describe('notices about a code or an invite that a founder put right', () => {
  it('a code that is somebody else’s name: why, the new one, and where to swap it (6.7, 6.8)', () => {
    const { subject, body } = moved();
    expect(subject).toBe('Your code is T48213 now');
    expect(body).toMatch(/^MAYA is the name of a well-known channel that belongs to someone else/);
    expect(body).toContain('never had a credited sale (Creator Terms 6.7)');
    expect(body).toContain('Your new code is T48213. It works on every game from now on.');
    expect(body).toContain('You lose no commission');
    expect(body).toContain('Swap MAYA for T48213 wherever you share it');
    expect(body).toContain('the launch sign-ups it already had');
    // It works when the account does.
    expect(moved({ works: false }).body).toContain('It works as soon as your account does.');
    expect(moved({ works: false }).body).not.toContain('from now on. You lose');
    // An older one of theirs went, and the one that they share stays.
    const older = moved({ was: 'MAYA_OLD', code: 'MAYA', isNew: false });
    expect(older.subject).toBe('MAYA_OLD isn’t your code any more');
    expect(older.body).toContain('Your code MAYA stays yours.');
    expect(older.body).not.toContain('new code');
  });

  it('whoever gets a code: that the one before keeps working (6.5)', () => {
    const { subject, body } = codeReceivedNotice({ code: 'MAYA' });
    expect(subject).toBe('MAYA is your code now');
    expect(body).toContain('It’s the one you share from now on.');
    expect(body).toContain('it keeps working, and its sales still count for you');
  });

  it('who invited a streamer: the share in our words, and never who it is about (36.10, 36.18)', () => {
    const given = referralGivenNotice().body;
    expect(given).toContain(
      `we pay you ${formatShare(terms.referral_bps)} of that sale after sales tax and card fees`,
    );
    expect(given).toContain('It never comes out of what they earn.');
    const taken = referralTakenNotice({ origin }).body;
    expect(taken).toContain('it was someone else');
    // Nothing of whether that streamer has sold anything.
    for (const text of [given, taken]) expect(text).not.toMatch(/hasn’t|haven’t|first sale|yet/);
  });

  it('one person with two accounts: what shows it, and what becomes of the share (36.24)', () => {
    const texts = SIGNS.map((by) => referralVoidedNotice({ by, origin }).body);
    expect(new Set(texts.map((text) => text.split('\n\n')[0])).size).toBe(SIGNS.length);
    for (const text of texts) {
      expect(text).toContain('we keep the shares from that account that are still on hold');
      expect(text).toContain('its later sales pay you none');
      expect(text).toContain('The commission that you earn with your own code isn’t affected.');
    }
    const theirs = referralVoidedNotice({ by: 'told', origin }).body;
    expect(theirs).toMatch(/^You told us/);
    expect(theirs).not.toContain('we decided');
  });

  it('two people after all: what we had asked, and that it holds nothing again (36.21, 36.24)', () => {
    const { subject, body } = released;
    expect(subject).toBe('Your referral shares are no longer on hold');
    expect(body).toContain('have the same payout name, device and internet address.');
    expect(body).toContain('you’re two different people');
    expect(body).toContain('the same match won’t hold them again');
  });

  it('a decision says how to object, and the rest whom to tell of a mistake', () => {
    for (const { body } of decided) {
      expect(body).toContain(`write to us at ${origin}/contact`);
      expect(body).toContain(`within ${NOTICE_DAYS.objection} days`);
    }
    for (const { body } of told) {
      expect(body).toContain('If that’s a mistake, reply to our email.');
      expect(body).not.toContain('/contact');
    }
  });

  it('are plain sentences: nothing left unfilled, no link but ours, our words for an invite', () => {
    for (const { subject, body } of [...decided, ...told, released]) {
      const text = `${subject}\n${body}`;
      expect(text).not.toMatch(/undefined|null|NaN|Invalid|\{\{|!|\n{3}|\s\s$/);
      expect(text).not.toMatch(/recruit|network|referred|level/i);
      expect(subject.length, subject).toBeLessThanOrEqual(80);
      expect(copyProblems(text)).toEqual([]);
      const problems = checkDraft(body, { ourHosts: ourHosts({ PUBLIC_ORIGIN: origin }) });
      expect(problems.filter(({ kind }) => kind === 'link')).toEqual([]);
    }
  });
});

describe('notices about sales that count after all, or do not', () => {
  const sale = (day: number, game = 'Night Shift') => ({
    game,
    paidAt: new Date(Date.UTC(2027, 2, day, 18)),
  });
  const WHY: NoSale[] = ['stolen_card', 'software', 'paid_buyer', 'own_purchase'];
  const taken = (why: NoSale, sales = [sale(4)]) =>
    salesTakenBackNotice({ ...nameSales(sales), why, origin });

  it('names them as the dashboard does: the game and the day, the first of them first', () => {
    const first = (sales: ReturnType<typeof sale>[]) =>
      salesCreditedNotice(nameSales(sales)).body.split('.')[0];
    expect(first([sale(4)])).toBe(
      'We had kept back your commission on a sale of Night Shift from Mar 4, 2027',
    );
    expect(first([sale(9, 'Hollow Creek'), sale(4), sale(6)])).toBe(
      'We had kept back your commission on 3 sales: Night Shift from Mar 4, 2027, Night Shift from Mar 6, 2027 and Hollow Creek from Mar 9, 2027',
    );
    const many = Array.from({ length: 7 }, (_, day) =>
      sale(4 + day, day === 6 ? 'Hollow Creek' : undefined),
    );
    expect(first(many)).toBe(
      'We had kept back your commission on 7 sales of Night Shift and Hollow Creek, from Mar 4, 2027 to Mar 10, 2027',
    );
    expect(first(Array.from({ length: 7 }, () => sale(4)))).toMatch(
      /7 sales of Night Shift, from Mar 4, 2027$/,
    );
    expect(() => nameSales([])).toThrow(RangeError);
  });

  it('promise nothing for a sale whose money went back, and say which one it is', () => {
    const says = (...sales: { game: string; paidAt: Date; back?: boolean }[]) =>
      salesCreditedNotice(nameSales(sales)).body.split('\n\n').slice(1);
    const USUAL = /like any other sale\. .* your commission has cleared already/;
    const [one, ...rest] = says({ ...sale(4), back: true });
    expect(one).toBe(
      'The money for this sale went back to the buyer, so the sale pays you nothing. If the money comes to us again, you get your commission.',
    );
    expect(rest).toEqual([]);
    const both = says({ ...sale(4), back: true }, { ...sale(5), back: true });
    expect(both).toEqual([
      expect.stringContaining('went back to the buyers, so they pay you nothing') as string,
    ]);
    const [counts, different] = says(sale(4), { ...sale(9, 'Hollow Creek'), back: true });
    expect(counts).toMatch(USUAL);
    expect(different).toMatch(
      /^This is different for a sale of Hollow Creek from Mar 9, 2027\. .* pays you nothing\./,
    );
    expect(says(sale(4))).toEqual([expect.stringMatching(USUAL) as string]);
  });

  it('say why, by which clause, and how to object to it (8.2, 8.6, 27.13, 28)', () => {
    expect(taken('stolen_card').subject).toBe('We took back the commission on a sale');
    expect(taken('stolen_card').body).toContain(
      'It was paid with a stolen card, and orders like that earn no commission (Creator Terms 8.6).',
    );
    expect(taken('own_purchase', [sale(4), sale(5)])).toMatchObject({
      subject: 'We took back the commission on 2 sales',
      body: expect.stringContaining('We count them as your own purchases') as string,
    });
    expect(taken('own_purchase').body).toContain('(Creator Terms 8.2)');
    for (const why of WHY) {
      const { kind, body } = taken(why);
      expect(kind).toBe('review');
      expect(body).toContain('We never take money from your bank.');
      expect(body).toContain('If you disagree, tell us');
    }
    expect(salesCreditedNotice(nameSales([sale(4)]))).toMatchObject({
      subject: 'A sale counts for you after all',
      body: expect.not.stringContaining('disagree') as string,
    });
  });

  it('are plain sentences, with no link but ours', () => {
    for (const { subject, body } of [
      ...WHY.flatMap((why) => [taken(why), taken(why, [sale(4), sale(5)])]),
      salesCreditedNotice(nameSales([sale(4)])),
      salesCreditedNotice(nameSales([sale(4), sale(5)])),
      salesCreditedNotice(nameSales([sale(4), { ...sale(5), back: true }])),
      salesCreditedNotice(nameSales([{ ...sale(5), back: true }])),
    ]) {
      expect(copyProblems(`${subject}\n${body}`)).toEqual([]);
      expect(`${subject}\n${body}`).not.toMatch(/undefined|null|NaN|Invalid|\{\{|!|\n{3}|\s\s$/);
      expect(subject.length, subject).toBeLessThanOrEqual(80);
      const problems = checkDraft(body, { ourHosts: ourHosts({ PUBLIC_ORIGIN: origin }) });
      expect(problems.filter(({ kind }) => kind === 'link')).toEqual([]);
    }
  });
});
