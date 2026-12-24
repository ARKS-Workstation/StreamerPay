import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  automaticMail,
  fixtureInbox,
  htmlToReplyText,
  MAIL_READ_BYTES,
  parseMail,
  senderCheckOf,
  UnreadableMailError,
  wordsOf,
  type InboundMail,
} from './inbound';

const SERVER = 'mx.streamerpay.example';
const receivedAt = new Date('2026-11-03T09:12:44Z');

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/inbound/${name}.eml`, import.meta.url));
const read = (raw: Uint8Array | string, id = 'm1') =>
  parseMail(typeof raw === 'string' ? new TextEncoder().encode(raw) : raw, {
    id,
    receivedAt,
    server: SERVER,
  });
/** A message with these headers and this body. */
const mail = (headers: string, body = 'Hi') => read(`${headers}\r\n\r\n${body}`);

describe('reading a message people send us (plan 11.3 step 1)', () => {
  it('reads a plain reply', async () => {
    const plain = await read(fixture('plain'));
    expect(plain).toMatchObject({
      id: 'm1',
      receivedAt,
      from: 'maya@streams.example',
      senderCheck: 'pass',
      subject: 'Re: About the revenue from your streams',
      attachments: 0,
    });
    expect(automaticMail(plain)).toBeNull();
    expect(wordsOf(plain)).toEqual({
      text: 'Hi Alex,\n\nSounds fun. How do I get my code, and do I have to play it live?\n\nMaya',
      whole: false,
    });
  });

  it('reads an HTML-only reply as text, with where its links go', async () => {
    const html = await read(fixture('html-only'));
    expect(html).toMatchObject({
      from: 'kai@inbox.example',
      senderCheck: 'none',
      subject: 'Re: About the revenue from your streams 🎮',
      text: null,
    });
    expect(wordsOf(html).text).toBe(
      'Hey! I’m in 👍\n\n' +
        'Here is my channel (https://www.twitch.tv/kaiplays?tt=mail), and on YouTube I am ' +
        'https://youtube.com/@kaiplays.\n\nKai\n\nStreams daily',
    );
  });

  it('keeps only the words written above a Gmail quote', async () => {
    const gmail = await read(fixture('gmail-quoted'));
    const words = {
      text: 'Yes please! My channel is https://twitch.tv/samplays\n\nIs the 30% before or after tax?',
      whole: false,
    };
    expect(gmail.senderCheck).toBe('pass');
    expect(wordsOf(gmail)).toEqual(words);
    // The HTML part alone reads the same.
    expect(wordsOf({ text: null, html: gmail.html })).toEqual(words);
  });

  it('keeps only the words written above an Outlook quote', async () => {
    const desktop = await read(fixture('outlook-desktop'));
    const words = {
      text:
        'Hello,\n\nThanks, but I stopped streaming last year. I mostly paint now.\n\n' +
        'Med vänlig hälsning\nJo Berg',
      whole: false,
    };
    expect(desktop).toMatchObject({ from: 'jo@studio.example', attachments: 1 });
    expect(wordsOf(desktop)).toEqual(words);
    expect(wordsOf({ text: null, html: desktop.html })).toEqual(words);

    const web = await read(fixture('outlook-web'));
    expect(web).toMatchObject({ from: 'ines@canal.example', text: null });
    expect(wordsOf(web)).toEqual({ text: '¿Cuánto se gana por copia?', whole: false });
  });

  it('keeps answers written between the lines of ours', async () => {
    const inline = await read(fixture('apple-inline'));
    expect(wordsOf(inline).text).toBe('When do they come out?\n\nDone!\n\nSent from my iPhone');
  });

  it('uses the HTML part when the plain one says nothing', () => {
    expect(wordsOf({ text: ' \r\n', html: '<p>Count me in</p>' }).text).toBe('Count me in');
    const quoteOnly = '> Hi,\n> We make games.';
    expect(wordsOf({ text: quoteOnly, html: '<p>Yes!</p><blockquote>Hi,</blockquote>' })).toEqual({
      text: 'Yes!',
      whole: false,
    });
    // Only history in both: it is kept whole, for a person to read.
    expect(wordsOf({ text: quoteOnly, html: '<blockquote>Hi,</blockquote>' })).toMatchObject({
      whole: true,
      text: expect.stringContaining('We make games.') as unknown,
    });
    expect(wordsOf({ text: null, html: null })).toEqual({ text: '', whole: false });
  });
});

describe('who a message is from', () => {
  it('takes the one address the From header names', async () => {
    const from = async (value: string) => (await mail(`From: ${value}`)).from;
    expect(await from('Maya <Maya.Lind+games@Streams.EXAMPLE>')).toBe(
      'maya.lind+games@streams.example',
    );
    // The name is the sender's to write; only the address counts.
    expect(await from('"victim@good.example" <attacker@evil.example>')).toBe(
      'attacker@evil.example',
    );
    expect(await from('Team: a@b.example, c@d.example;')).toBeNull();
    expect(await from('nobody')).toBeNull();
    expect(await from('<>')).toBeNull();
    expect((await mail('Subject: No sender')).from).toBeNull();
  });

  it('believes only our own server about the sender', async () => {
    const results = (...values: string[]): InboundMail['headers'] =>
      values.map((value) => ({ name: 'authentication-results', value }));
    const check = (...values: string[]) => senderCheckOf(results(...values), SERVER);
    expect(check(`${SERVER}; spf=pass; dmarc=pass header.from=a.example`)).toBe('pass');
    expect(check(`MX.StreamerPay.example 1; dkim=none; DMARC=Fail (p=REJECT)`)).toBe('fail');
    expect(check(`${SERVER}; spf=pass smtp.mailfrom=a.example`)).toBe('none');
    expect(check(`${SERVER}; dmarc=none`)).toBe('none');
    expect(check()).toBe('none');
    // One the sender wrote: another server's, or ours below our own.
    expect(check('evil.example; dmarc=pass')).toBe('none');
    expect(check(`${SERVER}.evil.example; dmarc=pass`)).toBe('none');
    expect(check(`${SERVER}; dmarc=fail`, `${SERVER}; dmarc=pass`)).toBe('fail');
    expect((await read(fixture('outlook-web'))).senderCheck).toBe('fail');
  });

  it('trusts no message with two From headers', async () => {
    const two = await mail(
      `Authentication-Results: ${SERVER}; dmarc=pass\r\nFrom: a@good.example\r\nFrom: b@evil.example`,
    );
    expect(two.senderCheck).toBe('fail');
  });
});

describe('mail a program sent', () => {
  it('knows a bounce and an out-of-office answer by their headers', async () => {
    const bounce = await read(fixture('bounce'));
    expect(automaticMail(bounce)).toBe('bounce');
    // The copy of our own email inside it is not the sender's words.
    expect(wordsOf(bounce).text).not.toContain('Unsubscribe');
    expect(automaticMail(await read(fixture('out-of-office')))).toBe('auto_reply');
  });

  it.each([
    ['Auto-Submitted: auto-replied', 'auto_reply'],
    ['Auto-Submitted: no', null],
    ['X-Autoreply: yes', 'auto_reply'],
    ['X-Autoreply: no', null],
    ['X-Autorespond: Away until Monday', 'auto_reply'],
    ['Precedence: auto_reply', 'auto_reply'],
    ['Precedence: bulk', 'list'],
    ['Precedence: list', 'list'],
    ['List-Id: Streamers <streamers.lists.example>', 'list'],
    ['List-Unsubscribe: <mailto:leave@lists.example>', 'list'],
    ['Return-Path: <>', 'auto_reply'],
    ['Return-Path: <a@b.example>', null],
    // Outlook adds these to what people write.
    ['X-Auto-Response-Suppress: All', null],
    ['Importance: high', null],
  ])('%s', async (header, expected) => {
    expect(automaticMail(await mail(`From: a@b.example\r\n${header}`))).toBe(expected);
  });

  it('knows a mail server by its mailbox', async () => {
    expect(automaticMail(await mail('From: MAILER-DAEMON@mx.gone.example'))).toBe('bounce');
    expect(automaticMail(await mail('From: postmaster@gone.example'))).toBe('bounce');
    expect(automaticMail(await mail('From: postmaster.fan@gone.example'))).toBeNull();
  });
});

describe('mail that means harm, or is broken', () => {
  const HEADERS = 'From: a@b.example\r\nSubject: Hi';

  it('reads the words of a message however large what comes after them is', async () => {
    const file = `\r\n--x\r\nContent-Type: application/zip\r\nContent-Transfer-Encoding: base64\r\n\r\n${'QUFB'.repeat(
      MAIL_READ_BYTES / 4,
    )}\r\n--x--\r\n`;
    const huge = await read(
      `${HEADERS}\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\nContent-Type: text/plain\r\n\r\nHere is my clip${file}`,
    );
    expect(wordsOf(huge).text).toBe('Here is my clip');
    expect(huge.attachments).toBe(1);
  });

  it('bounds the words it keeps of an endless text', async () => {
    const started = performance.now();
    const text = wordsOf(await mail(HEADERS, 'word '.repeat(MAIL_READ_BYTES / 4))).text;
    const html = wordsOf(
      await mail(`${HEADERS}\r\nContent-Type: text/html`, '<p>word '.repeat(MAIL_READ_BYTES / 8)),
    ).text;
    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(html.length).toBeLessThanOrEqual(20_000);
    expect(html).toContain('word');
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it('gives up on a message past the limits, without quoting it', async () => {
    let nested = 'From: a@b.example\r\n';
    for (let i = 0; i < 300; i += 1) {
      nested += `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n`;
    }
    const messages = {
      nested: `${nested}Content-Type: text/plain\r\n\r\nsecret words`,
      parts: `From: a@b.example\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n${'--x\r\n\r\nsecret words\r\n'.repeat(1_000)}`,
      headers: `From: a@b.example\r\nX-Note: ${'secret words '.repeat(30_000)}\r\n\r\nHi`,
    };
    for (const [name, raw] of Object.entries(messages)) {
      const error: unknown = await read(raw).catch((caught: unknown) => caught);
      expect(error, name).toBeInstanceOf(UnreadableMailError);
      expect(String(error), name).toMatch(/^UnreadableMailError: the message cannot be read: EMAX/);
    }
  });

  it('reads broken and unknown encodings as far as they go', async () => {
    const latin = (header: string, body: string) =>
      read(Buffer.from(`From: a@b.example\r\n${header}\r\n\r\n${body}`, 'latin1'));
    expect(
      wordsOf(await latin('Content-Type: text/plain; charset=iso-8859-1', 'Hej då')).text,
    ).toBe('Hej då');
    expect(wordsOf(await latin('Content-Type: text/plain; charset=x-nope', 'Hej då')).text).toMatch(
      /^Hej d/,
    );
    const base64 = 'Content-Transfer-Encoding: base64';
    expect(wordsOf(await mail(`From: a@b.example\r\n${base64}`, 'c3RvcA!!==\r\n####')).text).toBe(
      'stop',
    );
    const quoted = 'Content-Transfer-Encoding: quoted-printable';
    expect(wordsOf(await mail(`From: a@b.example\r\n${quoted}`, 'stop=\r\n now =ZZ')).text).toBe(
      'stop now =ZZ',
    );
    expect(wordsOf(await mail('From: a@b.example', 'a\u0000b\u0007c')).text).toBe('abc');
    // Cut off in the middle of a file: the words before it are there.
    const cut = `From: a@b.example\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\n\r\nstop\r\n--x\r\nContent-Type: image/png\r\n${base64}\r\n\r\nQUFB`;
    expect(wordsOf(await read(cut)).text).toBe('stop');
  });

  it('never takes the words of a message inside the message for the sender’s', async () => {
    const forwarded = await mail(
      `${HEADERS}\r\nContent-Type: multipart/mixed; boundary=x`,
      '--x\r\n\r\nLook at this\r\n--x\r\nContent-Type: message/rfc822\r\n\r\nFrom: c@d.example\r\n\r\nplease unsubscribe me\r\n--x--',
    );
    expect(wordsOf(forwarded).text).toBe('Look at this');
  });

  it('keeps a subject to one short line', async () => {
    const { subject } = await mail(`From: a@b.example\r\nSubject: ${'long '.repeat(500)}`);
    expect(subject).toHaveLength(300);
    const folded = await mail('From: a@b.example\r\nSubject: =?utf-8?Q?Two=0Alines=00?=');
    expect(folded.subject).toBe('Two lines');
  });

  it('turns HTML into text and nothing else', () => {
    expect(
      htmlToReplyText(
        '<style>p{}</style><script>alert(1)</script><p>Hi <b>you</b></p><img src="https://t.example/p.gif" alt="x"><h1>Loud</h1><a href="https://a.example">https://a.example</a>',
      ).replace(/\s+/g, ' '),
    ).toBe('Hi you Loud https://a.example');
    const deep = '<div>'.repeat(50_000);
    expect(() => htmlToReplyText(`${deep}stop`)).not.toThrow();
  });
});

describe('an inbox of raw messages', () => {
  it('hands out what waits, the oldest first, until it is done', async () => {
    const inbox = fixtureInbox(
      {
        a: { raw: fixture('plain'), receivedAt },
        b: { raw: 'From: b@c.example\n\nHi', receivedAt },
      },
      { server: SERVER },
    );
    expect(await inbox.waiting(1)).toEqual(['a']);
    expect(await inbox.waiting(10)).toEqual(['a', 'b']);
    expect((await inbox.read('b')).from).toBe('b@c.example');
    await inbox.done('a');
    await inbox.done('a');
    expect(await inbox.waiting(10)).toEqual(['b']);
    expect(inbox.left).toEqual(['b']);
    await expect(inbox.read('a')).rejects.toThrow('no message a waits');
  });
});
