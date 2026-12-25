import { ourHosts } from '@sp/config';
import { describe, expect, it } from 'vitest';

import {
  checkDraft,
  checkNudge,
  checkVariant,
  E1_DRAFT,
  LINK_FIX_DRAFTS,
  linkFixPlatform,
  linkFixValues,
  linkFixWords,
  nudgeNote,
  type LinkFix,
} from './index';
import { SAMPLE_COMPANY, SAMPLE_ORIGIN } from './samples';

/** The email about a missing link (plan 10.4): its drafts, what it calls a video, and its words. */

const hosts = ourHosts({ PUBLIC_ORIGIN: SAMPLE_ORIGIN });
const TEXT = `Get Horror for less with code KAI. I earn a commission when you buy with my code.\n${SAMPLE_ORIGIN}/games/horror?code=KAI&s=n1ghtSh1ftA`;
const wordsFor = (fix: LinkFix, text = TEXT) =>
  linkFixWords(
    { ...LINK_FIX_DRAFTS[fix.platform], signature: 'Alex' },
    { ...fix, text },
    { origin: SAMPLE_ORIGIN, ourHosts: hosts },
  );
const titleOf = (title: string | null, platform: LinkFix['platform'] = 'youtube') =>
  linkFixValues({ platform, title }, hosts).title;

describe('the drafts', () => {
  it('pass the check that a founder’s approval asks for', () => {
    for (const draft of Object.values(LINK_FIX_DRAFTS)) {
      expect({ step: draft.step, problems: checkVariant(draft, { ourHosts: hosts }) }).toEqual({
        step: draft.step,
        problems: [],
      });
    }
  });

  it('are for a video and for a stream, and no other step is about a missing link', () => {
    expect(linkFixPlatform('missing_link_video')).toBe('youtube');
    expect(linkFixPlatform('missing_link_stream')).toBe('twitch');
    for (const step of ['e1', 'reply_sign_in', 'missing_link', 'constructor']) {
      expect(linkFixPlatform(step)).toBeNull();
    }
  });

  it('have a slot for the title that no other message can use', () => {
    const problem = { kind: 'unknown_slot', found: '{{title}}' };
    const lead = { ...E1_DRAFT, subject: 'About {{title}}' };
    expect(checkVariant(lead, { ourHosts: hosts })).toEqual([{ field: 'subject', ...problem }]);
    expect(checkDraft('About {{title}}', { ourHosts: hosts })).toEqual([problem]);
  });
});

describe('what it calls the stream or the video', () => {
  it('is its title in quotation marks, whatever language that is in', () => {
    for (const title of [
      'Night one',
      '10% scarier than part 2 👻',
      'ホラーの夜',
      'ליל אימה',
      '…',
    ]) {
      expect(titleOf(title)).toBe(`“${title}”`);
    }
  });

  it('is cut between two words when it is long, and never through a letter', () => {
    const long = 'Night Shift, the whole game without a single light, and then once more backwards';
    expect(titleOf(long)).toBe('“Night Shift, the whole game without a single light, and…”');
    // Sixty fit.
    const sixty = 'n'.repeat(60);
    expect(titleOf(sixty)).toBe(`“${sixty}”`);
    expect(titleOf(`${sixty}n`)).toBe(`“${'n'.repeat(59)}…”`);
    // Some languages leave no gaps, and some letters are made of several characters.
    expect(titleOf('夜'.repeat(80))).toBe(`“${'夜'.repeat(59)}…”`);
    const family = '👨‍👩‍👧‍👦';
    expect(titleOf(family.repeat(70))).toBe(`“${family.repeat(59)}…”`);
  });

  it('is no title when it has none, or one that an email of ours may not carry', () => {
    expect([titleOf(null), titleOf(null, 'twitch')]).toEqual(['your video', 'your last stream']);
    for (const title of [
      'Free skins at evil.example',
      'NIGHT SHIFT https://evil.example/x',
      'my discord: discord.gg/abc',
      'evil dot com for more',
      '{{creator_share}} of everything',
      '} oops',
    ]) {
      expect(titleOf(title), title).toBe('your video');
    }
    // A link to us is ours.
    expect(titleOf(`Get it at ${hosts[0]}`)).toBe(`“Get it at ${hosts[0]}”`);
  });
});

describe('its words', () => {
  it('lead with the text to paste, and pass the message gate’s check with any title', () => {
    for (const platform of ['youtube', 'twitch'] as const) {
      for (const title of [
        ...[null, 'Night one', 'Part 2 of 5: 50% off?! $$$', 'https://evil.example', 'evil.com'],
        ...['{{luck}}', '“quoted”', 'a\\b', '//evil', 'javascript:alert(1)', 'x'.repeat(500)],
        ...['Site:evil.com', '★.ws', 'watch this. com', 'a@b.example', '1.5x speed', 'e.g. a run'],
      ]) {
        const words = wordsFor({ platform, title });
        const check = checkNudge(words, { origin: SAMPLE_ORIGIN, ourHosts: hosts });
        expect({ title, ...check }).toEqual({ title, leadFilled: true, problems: [] });
      }
    }
  });

  it('are laid out as a Note that opens the dashboard', () => {
    const frame = {
      company: SAMPLE_COMPANY,
      origin: SAMPLE_ORIGIN,
      unsubscribeUrl: `${SAMPLE_ORIGIN}/unsubscribe?t=x`,
    };
    const note = nudgeNote(wordsFor({ platform: 'youtube', title: 'Night one' }), frame);
    expect(note).toMatchObject({
      ...frame,
      subject: 'Your link is missing on “Night one”',
      paste: TEXT,
      button: { label: 'Open your dashboard', href: `${SAMPLE_ORIGIN}/dashboard` },
      signature: 'Alex',
    });
    expect(note.paragraphs[1]).toContain('We looked at the description of “Night one” and found');
    const stream = nudgeNote(wordsFor({ platform: 'twitch', title: null }), frame);
    expect(stream.subject).toBe('Nobody has used your link since your last stream');
  });
});
