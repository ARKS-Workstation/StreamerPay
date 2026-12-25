import { ourHosts } from '@sp/config';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';

import {
  checkDraft,
  checkVariant,
  E1_DRAFT,
  E3_PLAYTEST_DRAFT,
  fillSlots,
  LaunchEmail,
  launchEmail,
  PLAYTEST_INVITE_DRAFT,
  playtestInviteWords,
  playtestMoment,
  playtestMovedWords,
  playtestOverWords,
  playtestSlots,
  playtestValues,
  renderEmail,
  SIGN_IN_BUTTON,
  slotsIn,
  wordingProblems,
  type LaunchWords,
} from './index';
import { emailSamples, SAMPLE_COMPANY, SAMPLE_ORIGIN } from './samples';

/** What goes out about a playtest (plan 11.2 E3, T36): the drafts, the days, and the Launch layout. */

const hosts = ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN });
const NOW = new Date('2027-03-01T09:00:00Z');
const playtest = { game: 'Night Shift', endsAt: new Date('2027-03-21T18:00:00Z') };
const moment = { now: NOW, libraryUrl: `${SAMPLE_ORIGIN}/library` };
const frame = {
  company: SAMPLE_COMPANY,
  origin: SAMPLE_ORIGIN,
  unsubscribeUrl: `${SAMPLE_ORIGIN}/unsubscribe?t=x`,
};
const all = {
  invite: playtestInviteWords(PLAYTEST_INVITE_DRAFT, playtest, moment),
  moved: playtestMovedWords({ ...playtest, toldEnd: new Date('2027-03-14T08:05:00Z') }, moment),
  over: playtestOverWords(playtest, moment),
};
const NO_ART = { game: playtest.game, keyArt: null };

describe('the drafts about a playtest', () => {
  it('pass the check that a founder’s approval asks for', () => {
    for (const draft of [E3_PLAYTEST_DRAFT, PLAYTEST_INVITE_DRAFT]) {
      expect({ step: draft.step, problems: checkVariant(draft, { ourHosts: hosts }) }).toEqual({
        step: draft.step,
        problems: [],
      });
    }
  });

  it('have slots of their own that no other message can use', () => {
    const uses = (step: string, slot: string) =>
      checkVariant(
        {
          ...(step === 'playtest_invite' ? PLAYTEST_INVITE_DRAFT : E1_DRAFT),
          step,
          preheader: `Until ${slot}.`,
        },
        { ourHosts: hosts },
      ).map(({ field, kind, found }) => [field, kind, found]);
    const unknown = (slot: string) => [['preheader', 'unknown_slot', slot]];
    expect(uses('playtest_invite', '{{playtest_end}}')).toEqual([]);
    expect(uses('e3_playtest', '{{game}}')).toEqual([]);
    // A lead gets no fourth email, so E3 cannot name a day that may move.
    expect(uses('e3_playtest', '{{playtest_end}}')).toEqual(unknown('{{playtest_end}}'));
    expect(uses('e1', '{{game}}')).toEqual(unknown('{{game}}'));
    for (const step of ['e1', 'playtest', 'constructor']) expect(playtestSlots(step)).toEqual([]);
    expect(checkDraft('Play {{game}}', { ourHosts: hosts })).toHaveLength(1);
  });

  it('name the end of the playtest where creators read it, since we promise to tell them', () => {
    const body = 'Your build is in your library.';
    const preheader = 'It works until {{playtest_end}}.';
    expect(
      checkVariant({ ...PLAYTEST_INVITE_DRAFT, preheader, body }, { ourHosts: hosts }),
    ).toEqual([{ field: 'body', kind: 'missing_slot', found: '{{playtest_end}}' }]);
  });

  it('have the shape of their layout: a Launch is one paragraph, a Note two to five', () => {
    const shape = (step: string, paragraphs: number) =>
      checkVariant(
        {
          ...(step === 'e3_playtest' ? E3_PLAYTEST_DRAFT : PLAYTEST_INVITE_DRAFT),
          body: Array.from({ length: paragraphs }, () =>
            step === 'e3_playtest' ? 'Play it.' : 'It ends {{playtest_end}}.',
          ).join('\n\n'),
        },
        { ourHosts: hosts },
      );
    expect(shape('playtest_invite', 1)).toEqual([]);
    expect(shape('playtest_invite', 2)).toEqual([
      { field: 'body', kind: 'one_paragraph', found: '2 paragraphs' },
    ]);
    expect(shape('e3_playtest', 1)).toEqual([
      { field: 'body', kind: 'paragraphs', found: '1 paragraphs' },
    ]);
  });

  it('E3 is a Note with the one sign-in button, and says that it is the last', async () => {
    const sample = emailSamples().find(({ name }) => name === 'lead-e3');
    const { html, text } = await renderEmail(sample?.element ?? createElement('p'));
    expect(html.match(/class="sp-button"/g)).toHaveLength(1);
    expect(text).toContain(SIGN_IN_BUTTON);
    expect(text).toContain('This is our last email unless you sign in or write back.');
    // The pitch is always this one (design 9.4).
    expect(text).toContain('30% of each sale after sales tax and card fees');
    expect(slotsIn(Object.values(E3_PLAYTEST_DRAFT).join(' '))).toEqual(['game', 'creator_share']);
  });
});

describe('the end of a playtest in an email', () => {
  it('is a day and a time in UTC, with the year only when that is not this one', () => {
    expect(playtestMoment(playtest.endsAt, NOW)).toBe('March 21 at 18:00 UTC');
    expect(playtestMoment(new Date('2028-01-05T07:30:00Z'), NOW)).toBe(
      'January 5, 2028 at 07:30 UTC',
    );
    // The day in UTC, wherever this runs.
    expect(playtestMoment(new Date('2027-03-21T23:59:59Z'), NOW)).toBe('March 21 at 23:59 UTC');
    expect(playtestValues(playtest, NOW)).toMatchObject({
      game: 'Night Shift',
      playtest_end: 'March 21 at 18:00 UTC',
      creator_share: '30%',
    });
  });
});

describe('what creators hear of a playtest', () => {
  it('keeps to the rules for drafts, and links to nothing but us', () => {
    const found = (words: LaunchWords) =>
      wordingProblems(words, { origin: SAMPLE_ORIGIN, ourHosts: hosts });
    for (const [name, words] of Object.entries(all)) {
      expect({ name, problems: found(words) }).toEqual({ name, problems: [] });
    }
    expect(found({ ...all.invite, preheader: 'It takes 5 minutes.' })).toEqual(['digit']);
    const button = { label: 'Get it', href: 'https://evil.example/library' };
    expect(found({ ...all.invite, button })).toEqual(['link']);
    // A game’s name comes from our own table, and an email of ours links nowhere else all the same.
    const values = { ...all.invite.values, game: 'evil.example' };
    expect(found({ ...all.invite, values })).toEqual(['link']);
  });

  it('names the end: of the invitation, the new and the old one when it moved, and the real one', () => {
    const says = (words: (typeof all)['moved']) =>
      [words.subject, words.preheader, ...words.paragraphs].map((text) =>
        fillSlots(text, words.values),
      );
    expect(says(all.invite).join(' ')).toContain('It works until March 21 at 18:00 UTC');
    expect(says(all.moved)).toEqual([
      'The Night Shift playtest now ends March 21 at 18:00 UTC',
      'We told you March 14 at 08:05 UTC before.',
      'The end of the playtest has moved. Your build works until March 21 at 18:00 UTC, not until March 14 at 08:05 UTC.',
    ]);
    expect(says(all.over).join(' ')).toContain('The playtest ended March 21 at 18:00 UTC, sooner');
  });

  it('is laid out as a Launch: the game’s name, one paragraph, and a button to the library', async () => {
    const keyArt = { url: `${SAMPLE_ORIGIN}/art.jpg`, alt: 'Night Shift: a hall with one lamp' };
    const email = launchEmail(all.invite, { game: playtest.game, keyArt }, frame);
    expect(email).toMatchObject({
      ...frame,
      subject: 'The Night Shift playtest is open',
      button: { label: 'Get the playtest build', href: `${SAMPLE_ORIGIN}/library` },
    });
    const { html, text } = await renderEmail(createElement(LaunchEmail, email));
    expect(html.match(/<h1\b[^>]*>Night Shift<\/h1>/g)).toHaveLength(1);
    expect(html.match(/class="sp-button"/g)).toHaveLength(1);
    // The picture fills the top of the card, and the words are all there without it.
    expect(html.indexOf('<img')).toBeLessThan(html.indexOf('<h1'));
    expect(html).toContain(`alt="${keyArt.alt}"`);
    // The plain text has headings in capitals.
    expect(text).toContain(email.game.toUpperCase());
    for (const part of [email.paragraph, email.button.href, frame.unsubscribeUrl]) {
      expect(text).toContain(part);
    }
    const bare = await renderEmail(
      createElement(LaunchEmail, launchEmail(all.over, NO_ART, frame)),
    );
    expect(bare.html).not.toContain('<img');
    expect(bare.text).toContain('Open your library');
  });

  it('is never sent with a paragraph too many, or without a way out', () => {
    const two = { ...all.invite, paragraphs: ['Play it.', 'Now.'] };
    expect(() => launchEmail(two, NO_ART, frame)).toThrow(/one paragraph/);
    expect(() => launchEmail({ ...two, paragraphs: [] }, NO_ART, frame)).toThrow(/one paragraph/);
    expect(() => launchEmail(all.invite, NO_ART, { ...frame, unsubscribeUrl: null })).toThrow(
      /unsubscribe/,
    );
  });
});
