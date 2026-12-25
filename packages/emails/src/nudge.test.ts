import { ourHosts } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { checkNudge, nudgeNote, SlotError, type NudgeWords } from './index';
import { SAMPLE_COMPANY, SAMPLE_ORIGIN } from './samples';

/** What the message gate asks about a nudge's words (plan 11.4, 11.5; T32). */

const PASTE = `Get the horror game with my link: ${SAMPLE_ORIGIN}/horror?c=KAI10&t=vod\nCode KAI10 takes 10% off. I earn from it. #ad`;

const money: NudgeWords = {
  leadsWith: 'money',
  leadSlot: 'pending_total',
  subject: 'Your last series brought in {{pending_total}}',
  preheader: 'The cozy game may suit your next one.',
  paragraphs: [
    'You have {{pending_total}} pending from {{sales_count}} sales.',
    'Each sale of the cozy game pays you about {{per_sale.cozy}}.',
  ],
  button: { label: 'Open your dashboard', href: `${SAMPLE_ORIGIN}/dashboard` },
  signature: 'Alex',
  values: { pending_total: '$41.20', sales_count: '5', 'per_sale.cozy': '$4.10' },
};
const { leadSlot: _slot, ...withoutSlot } = money;
const fix: NudgeWords = {
  ...withoutSlot,
  leadsWith: 'fix',
  subject: 'Your last video has no link',
  paragraphs: [
    'Your last video has no link to the game. Paste this into it:',
    'It takes a minute.',
  ],
  paste: PASTE,
};
const check = (words: NudgeWords, origin = SAMPLE_ORIGIN) =>
  checkNudge(words, { origin, ourHosts: ourHosts({ PUBLIC_ORIGIN: origin }) });

describe('what a nudge says (plan 11.4)', () => {
  it('leads with their money, a fix or something new, in its first lines', () => {
    expect(check(money)).toEqual({ leadFilled: true, problems: [] });
    expect(check(fix)).toEqual({ leadFilled: true, problems: [] });
    const opportunity: NudgeWords = {
      ...money,
      leadsWith: 'opportunity',
      leadSlot: 'per_sale.cozy',
      subject: 'A new game pays you about {{per_sale.cozy}} a sale',
    };
    expect(check(opportunity)).toEqual({ leadFilled: true, problems: [] });

    // Nothing pending is no money to lead with.
    expect(check({ ...money, values: { ...money.values, pending_total: '$0.00' } })).toEqual({
      leadFilled: false,
      problems: [],
    });
    // Only further down, or in no slot at all.
    const buried = { ...money, subject: 'Hi', paragraphs: ['How are you?', ...money.paragraphs] };
    expect(check(buried).leadFilled).toBe(false);
    expect(check({ ...withoutSlot, leadsWith: 'opportunity' }).leadFilled).toBe(false);
    expect(check({ ...fix, paste: ' ' }).leadFilled).toBe(false);
  });

  it('has every figure in a slot, also in the subject, the preview and the button', () => {
    const problem = (words: Partial<NudgeWords>) => check({ ...money, ...words }).problems;
    expect(problem({ subject: '{{pending_total}} from 5 sales' })).toEqual(['digit']);
    expect(problem({ preheader: 'You earn 30%' })).toEqual(['digit', 'percent_sign']);
    expect(problem({ button: { ...money.button, label: 'Get $5' } })).toEqual([
      'currency_sign',
      'digit',
    ]);
    expect(problem({ paragraphs: ['{{pending_total}}, and {{luck}}', 'Bye'] })).toEqual([
      'unknown_slot',
    ]);
  });

  it('has no link but ours, whoever wrote it', () => {
    const other = 'https://evil.example/x';
    const paragraphs = [`{{pending_total}}: ${other}`, 'Bye'];
    expect(check({ ...money, paragraphs }).problems).toEqual(['link']);
    // A value may hold what a stranger wrote.
    expect(
      check({ ...money, values: { ...money.values, sales_count: 'evil.example' } }).problems,
    ).toEqual(['link']);
    expect(check({ ...fix, paste: `${PASTE} ${other}` }).problems).toEqual(['link']);
    expect(check({ ...money, button: { ...money.button, href: other } }).problems).toEqual([
      'link',
    ]);
    // A copy of the site on this machine links to itself.
    const local = 'http://localhost:3000';
    const here: NudgeWords = {
      ...fix,
      paste: PASTE.replace(SAMPLE_ORIGIN, local),
      button: { ...fix.button, href: `${local}/dashboard` },
    };
    expect(check(here, local).problems).toEqual([]);
    expect(check(here).problems).toEqual(['link']);
  });

  it('goes out as a Note with its slots filled, or not at all', () => {
    const frame = {
      company: SAMPLE_COMPANY,
      origin: SAMPLE_ORIGIN,
      unsubscribeUrl: `${SAMPLE_ORIGIN}/unsubscribe?t=x`,
    };
    expect(nudgeNote(money, frame)).toEqual({
      ...frame,
      subject: 'Your last series brought in $41.20',
      preheader: money.preheader,
      paragraphs: [
        'You have $41.20 pending from 5 sales.',
        'Each sale of the cozy game pays you about $4.10.',
      ],
      button: money.button,
      signature: 'Alex',
    });
    expect(nudgeNote(fix, frame).paste).toBe(PASTE);
    expect(() => check({ ...money, values: { pending_total: '$41.20' } })).toThrow(SlotError);
  });
});
