import { describe, expect, it } from 'vitest';

import {
  ANSWER_MAX,
  ANSWER_SUBJECT_MAX,
  answerSubject,
  keptDraft,
  letterLine,
  letterText,
  type AnswerDraft,
} from './answers';

describe('text a founder typed or pasted', () => {
  it('has one kind of line end and of space, and nothing that cannot be seen', () => {
    expect(letterText('Hi Maya,\r\n\r\nYou\u00A0get\u2009it.\u2028Soon.\r')).toBe(
      'Hi Maya,\n\nYou get it.\nSoon.',
    );
    // A soft hyphen, zero-width spaces, a byte order mark, a word joiner, direction marks and a
    // bell, as they come along with a paste.
    expect(letterText('\uFEFFpay\u00ADout\u200B day\u2060 \u202Enow\u202C\u0007')).toBe(
      'payout day now',
    );
  });

  it('keeps an accent, an emoji and what holds it together', () => {
    expect(letterText('Zoe\u0308 👩\u200D💻 ❤\uFE0F')).toBe('Zoë 👩\u200D💻 ❤\uFE0F');
  });

  it('loses only empty space: spaces before a line end, and all but one empty line', () => {
    expect(letterText('\n\n  First.  \n \n\t\n\n- one\n- two   \n')).toBe('First.\n\n- one\n- two');
  });

  it('is one line for a subject or a name', () => {
    expect(letterLine(' Re:  your\r\n code\u200B \n')).toBe('Re: your code');
    expect(letterLine('\u200B \u00AD')).toBe('');
  });
});

describe('the subject of an answer', () => {
  it.each([
    ['When do I get paid?', 'Re: When do I get paid?'],
    ['Re: Your code is waiting', 'Re: Your code is waiting'],
    ['RE: re:Sv: AW : Your code', 'Re: Your code'],
    ['', 'Re: Your email'],
    ['Re:', 'Re: Your email'],
    // Not a reply sign: a word that starts like one.
    ['Refunds: how?', 'Re: Refunds: how?'],
  ])('is theirs with one "Re:" in front: %j', (theirs, ours) => {
    expect(answerSubject(theirs)).toBe(ours);
  });

  it('is one line that a mail program can show, whatever they wrote', () => {
    expect(answerSubject('Hi\r\nBcc: everyone@example.com')).toBe(
      'Re: Hi Bcc: everyone@example.com',
    );
    const long = answerSubject('😀'.repeat(200));
    expect(long.length).toBeLessThanOrEqual(ANSWER_SUBJECT_MAX);
    expect(long).toMatch(/^Re: (?:😀)+…$/u);
  });
});

describe('what is kept of a draft (plan 11.3, P22)', () => {
  const given = new Map([
    ['A1', 'id-1'],
    ['A2', 'id-2'],
  ]);
  const said = (changes: Partial<AnswerDraft> = {}): AnswerDraft => ({
    answers_used: ['A1'],
    not_covered: '',
    draft: 'You get {{creator_share}} of each sale after sales tax and card fees.',
    ...changes,
  });

  it('is the text, the answers it was made from and what is missing', () => {
    expect(
      keptDraft(
        said({ answers_used: ['A2', ' a1', 'A2'], not_covered: 'They ask for a contract.\n' }),
        given,
      ),
    ).toEqual({
      text: 'You get {{creator_share}} of each sale after sales tax and card fees.',
      missing: 'They ask for a contract.',
      answerIds: ['id-2', 'id-1'],
    });
  });

  it('is nothing of a text that names none of the answers it was given', () => {
    for (const answers of [[], ['A3'], ['constructor'], ['id-1']]) {
      expect(keptDraft(said({ answers_used: answers, not_covered: 'All of it.' }), given)).toEqual({
        text: '',
        missing: 'All of it.',
        answerIds: [],
      });
    }
  });

  it('names no answer when there is no draft', () => {
    expect(keptDraft(said({ draft: ' \n\u200B' }), given)).toEqual({
      text: '',
      missing: '',
      answerIds: [],
    });
  });

  it('is no longer than an answer may be', () => {
    const kept = keptDraft(
      said({ draft: 'word '.repeat(5_000), not_covered: 'gap '.repeat(5_000) }),
      given,
    );
    expect(kept.text).toHaveLength(ANSWER_MAX);
    expect(kept.text.endsWith('…')).toBe(true);
    expect(kept.missing).toHaveLength(300);
    expect(kept.missing.endsWith('…')).toBe(true);
  });
});
