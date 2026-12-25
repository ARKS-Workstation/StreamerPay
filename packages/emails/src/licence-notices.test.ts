import { NOTICE_DAYS, ourHosts } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { checkDraft } from './draft-check';
import {
  BREACH_IS,
  endedNotice,
  gaveUpNotice,
  givenBackNotice,
  keptNotice,
  pausedNotice,
  plannedEndNotice,
  type Breach,
  type LicenceNotice,
} from './licence-notices';

const origin = 'https://streamerpay.example';
const game = 'Hollow Hour';
const BREACHES = Object.keys(BREACH_IS) as Breach[];
const BOTH = [true, false];
const endsOn = new Date('2027-03-17');
const toldAt = new Date('2027-03-02T10:00:00Z');
const facts = 'Your copy was uploaded to a forum on March 1.';

const planned = BREACHES.flatMap((breach) =>
  BOTH.flatMap((paused) =>
    BOTH.map((bought) => plannedEndNotice({ game, breach, facts, paused, bought, endsOn, origin })),
  ),
);
const paused = pausedNotice({ game, facts, toldAt, origin });
const ended = BREACHES.flatMap((breach) =>
  ['', 'We compared the files.'].flatMap((words) =>
    BOTH.map((bought) => endedNotice({ game, breach, words, toldAt, bought, origin })),
  ),
);
const kept = (['fixed', 'wrong'] as const).flatMap((why) =>
  BOTH.flatMap((was) =>
    BOTH.flatMap((disputed) =>
      ['', 'Thanks for the invoice.'].map((words) =>
        keptNotice({ game, why, paused: was, disputed, words }),
      ),
    ),
  ),
);
const back = (['wrong', 'asked'] as const).flatMap((why) =>
  BOTH.map((disputed) => givenBackNotice({ game, why, disputed, words: '' })),
);
const gaveUp = BOTH.map((bought) => gaveUpNotice({ game, bought }));
const all: LicenceNotice[] = [...planned, paused, ...ended, ...kept, ...back, ...gaveUp];

describe('what we write about a licence (Game Licence 14, Buyer Terms 18)', () => {
  it('a planned end says what happened, which clause it breaks, how to put it right, and the day (14.2)', () => {
    for (const { body } of planned) {
      expect(body).toContain(`What we think happened: ${facts}`);
      expect(body).toMatch(/That breaks clause 14\.1 \([a-e]\) of our Game Licence: /);
      expect(body).toMatch(/How to put it right: \S.+\. Then reply to this email\./);
      expect(body).toContain('If you do that before Mar 17, 2027, you keep the game.');
      expect(body).toContain('If you do neither, the licence ends on Mar 17, 2027.');
    }
    const clauses = BREACHES.map((breach) => BREACH_IS[breach].clause);
    expect(clauses).toEqual(['14.1 (a)', '14.1 (b)', '14.1 (c)', '14.1 (d)', '14.1 (e)']);
  });

  it('says whether they can go on playing until then (14.3, 14.4)', () => {
    const plan = (is: boolean) =>
      plannedEndNotice({ game, breach: 'copies', facts, paused: is, bought: true, endsOn, origin });
    expect(plan(false).subject).toBe('We plan to end your licence for Hollow Hour');
    expect(plan(false).body).toContain('Until then nothing changes, and you can play it.');
    expect(plan(false).body).toContain('Your licence keeps working until then.');
    expect(plan(false).body).not.toMatch(/pause/i);
    expect(plan(true).subject).toBe('We’ve paused your copy of Hollow Hour');
    for (const { body } of [plan(true), paused]) {
      expect(body).toContain('waiting would do serious harm (clause 14.4 of our Game Licence)');
      expect(body).toContain('you can’t download, activate or renew it');
      expect(body).toContain('If we were wrong, you get it back at once.');
      expect(body).not.toContain('keeps working');
    }
    expect(paused.body).toContain('On Mar 2, 2027 we wrote to you');
  });

  it('every decision against them says who reads an objection, and by when (14.3, 18.6)', () => {
    for (const { body } of [...planned, paused, ...ended]) {
      expect(body).toContain(`reply to this email or write to us at ${origin}/contact`);
      expect(body).toContain('A person reads it and decides');
      expect(body).toContain(`with our reasons within ${NOTICE_DAYS.objection} days`);
    }
    for (const { body } of ended) {
      expect(body).toContain('as we wrote to you on Mar 2, 2027');
      expect(body).toContain('You can also go to a consumer body or to court.');
      expect(body).toContain('uninstall it and delete your copies');
    }
    for (const { body } of [...kept, ...back, ...gaveUp]) expect(body).not.toContain('/contact');
  });

  it('gives our reasons where a founder wrote some, and no empty line where not', () => {
    expect(
      ended.filter(({ body }) => body.includes('Our reasons: We compared the files.')),
    ).toHaveLength(10);
    expect(ended.filter(({ body }) => /Our reasons/.test(body))).toHaveLength(10);
  });

  it('speaks of a refund only to somebody who bought it', () => {
    for (const notice of [plannedEndNotice, endedNotice]) {
      const about = { game, facts, words: '', toldAt, paused: false, endsOn, origin };
      const text = (bought: boolean) => notice({ ...about, breach: 'copies', bought }).body;
      expect(text(true)).toContain('so does any refund that the law gives you');
      expect(text(false)).not.toMatch(/refund/i);
    }
    expect(gaveUpNotice({ game, bought: true }).body).toContain('This isn’t a refund.');
    expect(gaveUpNotice({ game, bought: false }).body).not.toMatch(/refund/i);
  });

  it('a copy that they keep: whether it works again, or waits for their bank', () => {
    const keep = (was: boolean, disputed: boolean) =>
      keptNotice({ game, why: 'wrong', paused: was, disputed, words: '' }).body;
    expect(keep(false, false)).toBe(
      'We looked at it again, and we were wrong. You keep your licence for Hollow Hour, and we’re sorry for the trouble.',
    );
    expect(keep(true, false)).toContain('It isn’t paused any more');
    for (const was of BOTH) {
      expect(keep(was, true)).toContain('It stays on hold for another reason');
      expect(keep(was, true)).not.toContain('as before');
    }
    expect(givenBackNotice({ game, why: 'wrong', disputed: false, words: '' }).body).toContain(
      'We were wrong to end your licence for Hollow Hour.',
    );
  });

  it('are plain sentences: nothing left unfilled, no link but ours, no shouting', () => {
    for (const { subject, body } of all) {
      const text = `${subject}\n${body}`;
      expect(text).not.toMatch(/undefined|null|NaN|Invalid|\{\{|!|\n{3}|\s\s$|false|true/);
      // The name of the conversation goes behind it: " (#K7Q2MD)".
      expect(subject.length + 10, subject).toBeLessThanOrEqual(80);
      const problems = checkDraft(body, { ourHosts: ourHosts({ PUBLIC_ORIGIN: origin }) });
      expect(problems.filter(({ kind }) => kind === 'link')).toEqual([]);
    }
  });
});
