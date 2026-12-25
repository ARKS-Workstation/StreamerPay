import { ourHosts } from '@sp/config';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';

import {
  checkVariant,
  E3_LAUNCH_DRAFT,
  isLaunchStep,
  LAUNCH_CODE_DRAFT,
  LAUNCH_DRAFT,
  LaunchEmail,
  launchEmail,
  launchWords,
  newsSlots,
  renderEmail,
  SIGN_IN_BUTTON,
  wordingProblems,
} from './index';
import { emailSamples, SAMPLE_COMPANY, SAMPLE_ORIGIN } from './samples';

/** What goes out when a game goes on sale (plan 9.5, 11.2 E3; design 10.2 Launch). */

const hosts = ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN });
const page = `${SAMPLE_ORIGIN}/games/night-shift`;
const frame = {
  company: SAMPLE_COMPANY,
  origin: SAMPLE_ORIGIN,
  unsubscribeUrl: `${SAMPLE_ORIGIN}/unsubscribe?t=x`,
};
const withCode = (code: string) =>
  launchWords(LAUNCH_CODE_DRAFT, { game: 'Night Shift', code }, `${page}?code=${code}`);
const without = launchWords(LAUNCH_DRAFT, { game: 'Night Shift', code: null }, page);
const read = (words: typeof without) =>
  renderEmail(
    createElement(LaunchEmail, launchEmail(words, { game: 'Night Shift', keyArt: null }, frame)),
  );

describe('the drafts about a launch', () => {
  const drafts = [LAUNCH_CODE_DRAFT, LAUNCH_DRAFT, E3_LAUNCH_DRAFT];

  it('pass the check that a founder’s approval asks for', () => {
    for (const draft of drafts) {
      expect([draft.step, checkVariant(draft, { ourHosts: hosts })]).toEqual([draft.step, []]);
    }
    expect(drafts.map(({ step }) => isLaunchStep(step))).toEqual([true, true, false]);
  });

  it('name the code only where there is one, and have to name it there', () => {
    expect(newsSlots('launch_code')).toEqual(['game', 'code']);
    expect(newsSlots('launch')).toEqual(['game']);
    const body = '{{game}} is on sale with code {{code}}.';
    const found = (draft: typeof LAUNCH_DRAFT) =>
      checkVariant({ ...draft, body }, { ourHosts: hosts }).map(({ kind }) => kind);
    expect(found(LAUNCH_CODE_DRAFT)).toEqual([]);
    expect(found(LAUNCH_DRAFT)).toEqual(['unknown_slot']);
    expect(
      checkVariant({ ...LAUNCH_CODE_DRAFT, body: '{{game}} is on sale now.' }, { ourHosts: hosts }),
    ).toEqual([{ field: 'body', kind: 'missing_slot', found: '{{code}}' }]);
  });
});

describe('the launch email', () => {
  it('has the streamer’s code in its words and on its one button, and says that they earn', async () => {
    // A code can have a figure in it, which no draft may.
    const words = withCode('YOSHI2');
    expect(wordingProblems(words, { origin: SAMPLE_ORIGIN, ourHosts: hosts })).toEqual([]);
    const { html, text } = await read(words);
    expect(text).toContain('Code YOSHI2 takes 10% off the price.');
    expect(text).toContain('The streamer behind the code earns a commission when you buy with it.');
    expect(html.match(/class="sp-button"/g)).toHaveLength(1);
    expect(html).toContain('Get it with code YOSHI2');
    expect(html).toContain(`href="${page}?code=YOSHI2"`);
    expect(html).toContain(frame.unsubscribeUrl);
  });

  it('leads to the store when no streamer brought them', async () => {
    expect(wordingProblems(without, { origin: SAMPLE_ORIGIN, ourHosts: hosts })).toEqual([]);
    const { html, text } = await read(without);
    expect(text).toContain('this is the one email you asked us for');
    expect(html).toContain('See it in the store');
    expect(html).toContain(`href="${page}"`);
    expect(text).not.toContain('{{');
  });

  it('never promises an income, a price or a rush', () => {
    for (const { step, subject, preheader, body } of [
      LAUNCH_CODE_DRAFT,
      LAUNCH_DRAFT,
      E3_LAUNCH_DRAFT,
    ]) {
      const all = [subject, preheader, body].join(' ');
      expect(all, step).not.toMatch(/\$|only today|hurry|last chance|limited time|guarantee/i);
    }
  });

  it('E3 at a launch is a Note with the one sign-in button, and says that it is the last', async () => {
    const sample = emailSamples().find(({ name }) => name === 'lead-e3-launch');
    const { html, text } = await renderEmail(sample?.element ?? createElement('p'));
    expect(html.match(/class="sp-button"/g)).toHaveLength(1);
    expect(text).toContain(SIGN_IN_BUTTON);
    expect(text).toContain('This is our last email unless you sign in or write back.');
    expect(text).toContain('30% of each sale after sales tax and card fees');
  });
});
