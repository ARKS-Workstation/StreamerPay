import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  NO_STOP,
  STOP_AND_MORE,
  STOP_ELSEWHERE_FIXTURES,
  STOP_ONLY,
  STOP_WORDY,
} from './fixtures/stop-requests';
import { stopRequest, type StopReading } from './stop-request';

const read = (text: string, reading: Partial<StopReading> = {}) =>
  stopRequest({ subject: '', text, whole: false, automatic: false, ...reading });

/** Our own emails to leads as their text parts, which come back in quotes. */
const OURS = ['lead-e1', 'lead-e2', 'lead-reply'].map((name) =>
  readFileSync(new URL(`../../../docs/emails/${name}.txt`, import.meta.url), 'utf8'),
);

describe('the keyword pre-filter (plan 11.3 step 2, AT-43)', () => {
  it.each(STOP_ONLY)('reads a request, and nothing else, in %j', (text) => {
    expect(read(text)).toEqual({ only: true });
  });

  it.each(STOP_AND_MORE)('reads the request in %j, and that there is more to read', (text) => {
    expect(read(text)).toEqual({ only: false });
  });

  it.each(STOP_WORDY)('reads the request in %j', (text) => {
    expect(read(text)).not.toBeNull();
  });

  it.each(
    Object.entries(STOP_ELSEWHERE_FIXTURES).flatMap(([language, texts]) =>
      texts.map((text) => [language, text] as const),
    ),
  )('reads the request in %s: %j', (_language, text) => {
    expect(read(text)).not.toBeNull();
  });

  it.each(NO_STOP)('reads no request in %j', (text) => {
    expect(read(text)).toBeNull();
  });

  it('reads letters from other alphabets that are drawn the same, and hidden characters', () => {
    // Cyrillic с, о, р; a zero-width space; fullwidth letters; a soft hyphen.
    for (const text of ['ѕtор', 'st\u{200B}op', 'ＳＴＯＰ', 'unsub\u{AD}scribe', 'Ünsübscrîbe']) {
      expect(read(text), text).toEqual({ only: true });
    }
  });

  describe('the subject line', () => {
    it('counts when it is theirs, with an empty message or another one', () => {
      expect(read('', { subject: 'unsubscribe' })).toEqual({ only: true });
      expect(read('', { subject: 'Please remove me from your list' })).toEqual({ only: true });
      expect(read('Thanks', { subject: 'STOP' })).toEqual({ only: true });
      expect(read('see subject', { subject: 'unsubscribe me' })).toEqual({ only: false });
      expect(read('', { subject: 'Unsubscribe and delete my data' })).toEqual({ only: false });
    });

    it('counts after "Re:" only when all of it is the request, since the rest is our line', () => {
      expect(read('', { subject: 'Re: unsubscribe' })).toEqual({ only: true });
      expect(read('', { subject: 'RE: AW: Please unsubscribe me' })).toEqual({ only: true });
      expect(read('Sounds good!', { subject: 'Re: Your code, and how to stop it' })).toBeNull();
      expect(
        read('Sounds good!', { subject: 'SV: Remove me? Not yet: your launch list' }),
      ).toBeNull();
      // Our own line, whatever it says of money, does not make a request a longer one.
      expect(read('unsubscribe', { subject: 'Re: Get paid for your next stream' })).toEqual({
        only: true,
      });
    });

    it('never turns a wish to stay into a request', () => {
      expect(read('I am in', { subject: "please don't remove me" })).toBeNull();
      expect(read('I am in', { subject: 'Stop by my stream tonight' })).toBeNull();
    });
  });

  describe('a message with our own email in it', () => {
    it.each(OURS)('finds no request in our email itself', (ours) => {
      const quoted = ours.replace(/^/gm, '> ');
      for (const text of [ours, quoted, `Alex wrote:\n${quoted}`]) {
        expect(read(text, { whole: true })).toBeNull();
        expect(read(text)).toBeNull();
        expect(read(text, { automatic: true })).toBeNull();
      }
      // As other mail programs turn our footer into text, its link included or lost.
      const footer = /Unsubscribe (\S+) from these emails\./;
      expect(ours).toMatch(footer);
      for (const own of [
        'Unsubscribe <$1> from these emails.',
        'Unsubscribe ($1) from these emails.',
        'Unsubscribe\n<$1> from these emails.',
        'Unsubscribe from these emails.',
        '*Unsubscribe* from these emails.',
      ]) {
        const text = ours.replace(footer, own);
        expect(read(text, { whole: true }), own).toBeNull();
      }
    });

    it.each(OURS)('finds what they wrote inside it', (ours) => {
      for (const theirs of [
        'STOP',
        'unsubscribe',
        'please remove me from this list',
        'sluta mejla mig',
        'Please do not contact me again, thanks',
      ]) {
        const quoted = ours.replace(/^/gm, '> ');
        expect(read(`${quoted}\n> ${theirs}\n`, { whole: true }), theirs).toEqual({ only: false });
        expect(read(`${theirs}\n${ours}`, { whole: true }), theirs).toEqual({ only: false });
      }
    });
  });

  describe('what a program sent', () => {
    it('counts only when it names the address it speaks for', () => {
      const automatic = (text: string) => read(text, { automatic: true });
      expect(
        automatic(
          'This mailbox is no longer read. Please remove this address from your mailing list.',
        ),
      ).toEqual({ only: false });
      expect(automatic('Maya has left the company. Please stop sending us emails.')).toEqual({
        only: false,
      });
      expect(
        automatic(
          'I am away until Monday and will stop by my inbox now and then.\n\nTo stop these notices, unsubscribe at https://agency.example/news',
        ),
      ).toBeNull();
      expect(automatic('Unsubscribe | Preferences')).toBeNull();
      expect(automatic('STOP')).toBeNull();
    });
  });

  it('reads the footer below a signature as a footer', () => {
    const signed = (text: string, signature: string) => read(`${text}\n\n-- \n${signature}`);
    expect(signed('I am in!', 'Maya\nUnsubscribe | Preferences')).toBeNull();
    expect(signed('I am in!', 'Stop the grind Studio')).toBeNull();
    expect(signed('STOP', 'Maya')).toEqual({ only: true });
    expect(signed('How much is it?', 'please remove me from your list')).toEqual({ only: false });
    // Nothing above it: then what is below is what they wrote.
    expect(read('--\nunsubscribe')).toEqual({ only: true });
  });

  it('finds the request in a wall of text', () => {
    const words = Array.from({ length: 2_000 }, (_, i) => `word${i}`);
    for (const at of [0, 55, 61, 89, 95, 1_000, 1_990]) {
      const text = [...words.slice(0, at), 'please unsubscribe me', ...words.slice(at)].join(' ');
      expect(read(text), String(at)).toEqual({ only: false });
    }
  });

  it('reads the worst a stranger can send in no time', () => {
    const worst = [
      'stop ',
      'please ',
      'can you ',
      'do not ',
      'never stop emailing me ',
      'i can not stop sending ',
      'if you want to ',
      'you ',
      'a.',
      's t o p',
      'a ',
      'x',
      '@',
      'a@',
      '<https://',
      '<',
      '( ',
      '\n',
      ' ',
      '- ',
      '-- \n',
      'unsubscrib ',
      'Stop Emailing ',
      'не ',
      'ne me ',
      '退',
      '\u{0301}',
      '🛑',
    ].map((piece) => piece.repeat(Math.ceil(20_000 / piece.length)));
    for (const text of worst) {
      const started = performance.now();
      read(text);
      read(text, { whole: true, subject: text.slice(0, 500) });
      read(text, { automatic: true });
      expect(performance.now() - started, JSON.stringify(text.slice(0, 20))).toBeLessThan(1_500);
    }
  });
});
