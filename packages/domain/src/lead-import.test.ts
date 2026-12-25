import { describe, expect, it } from 'vitest';

import { CsvError, parseCsv } from './csv';
import {
  channelUrlHint,
  channelUrlInText,
  channelUrlsInText,
  checkLeadRow,
  countOutcomes,
  decideLeads,
  isEmailSyntaxOk,
  LeadImportError,
  addressesToLookUp,
  domainsToCheck,
  headerNames,
  mapColumns,
  parseFormDate,
  readLeadFile,
  type RawLead,
} from './lead-import';

describe('CSV (plan 11.1)', () => {
  it('reads quoted fields with commas, quotes and line breaks, CRLF, a BOM and a last line', () => {
    const text = '﻿email,notes\r\n"a@x.com","Hi, I ""stream""\nevery day"\r\n\r\nb@x.com,plain';
    expect(parseCsv(text)).toEqual([
      { line: 1, fields: ['email', 'notes'] },
      { line: 2, fields: ['a@x.com', 'Hi, I "stream"\nevery day'] },
      { line: 5, fields: ['b@x.com', 'plain'] },
    ]);
    expect(parseCsv('a,b\n')).toEqual([{ line: 1, fields: ['a', 'b'] }]);
    expect(parseCsv('a,,\n')).toEqual([{ line: 1, fields: ['a', '', ''] }]);
  });

  it('names the line and column of a quote that never ends, or a stray quote', () => {
    expect(() => parseCsv('a\n"b,c\n')).toThrow(new CsvError('a quoted field never ends', 2, 1));
    expect(() => parseCsv('a,b\nx,"b\nc,\n')).toThrow(
      /^Line 2, column 2: a quoted field never ends$/,
    );
    expect(() => parseCsv('a,b,c\nx,y,b"c\n')).toThrow(
      /^Line 2, column 3: a quote inside an unquoted field$/,
    );
  });
});

describe('lead columns (plan 11.1)', () => {
  it('finds the columns by their usual headers, or by the header given', () => {
    expect(mapColumns(['Timestamp', 'Your name', 'Email Address', 'Twitch', 'Comments'])).toEqual({
      formDate: 0,
      name: 1,
      email: 2,
      channelUrl: 3,
      notes: 4,
    });
    expect(mapColumns(['Contact', 'When'], { email: 'Contact', formDate: 'When' })).toEqual({
      email: 0,
      formDate: 1,
    });
  });

  it('needs an email column, a header that exists, and one field per column', () => {
    expect(() => mapColumns(['name'])).toThrow(LeadImportError);
    expect(() => mapColumns(['email'], { name: 'Nope' })).toThrow(/No column is headed "Nope"/);
    expect(() => mapColumns(['email', 'x'], { name: 'email' })).toThrow(/same column/);
  });

  it('says which problem it is, with the header and the columns found, so they can be chosen', () => {
    const problem = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return error instanceof LeadImportError
          ? { problem: error.problem, header: error.header, columns: error.columns }
          : error;
      }
      return null;
    };
    expect(problem(() => mapColumns([' Your name ', 'Contact email']))).toEqual({
      problem: 'no_email',
      header: ['Your name', 'Contact email'],
      columns: { name: 'Your name' },
    });
    expect(problem(() => mapColumns(['Email', 'Channel'], { notes: 'Channel' }))).toEqual({
      problem: 'shared_column',
      header: ['Email', 'Channel'],
      columns: { email: 'Email', channelUrl: 'Channel', notes: 'Channel' },
    });
    expect(problem(() => mapColumns(['Email'], { email: 'Mail' }))).toMatchObject({
      problem: 'unallKnownheader',
    });
    expect(problem(() => readLeadFile(''))).toMatchObject({ problem: 'empty', header: [] });
  });

  it('names a column with no header, or a header written twice, so it can be chosen', () => {
    expect(headerNames([' ', 'Email', 'Notes', 'Notes ', ''])).toEqual([
      'Column 1',
      'Email',
      'Notes',
      'Notes (2)',
      'Column 5',
    ]);
    // Headers that differ only in case are different names: each is chosen as written.
    expect(headerNames(['Email Address', 'Email address'])).toEqual([
      'Email Address',
      'Email address',
    ]);
    const typed = readLeadFile('Email Address,Email address\nform@x.example,typed@y.example', {
      email: 'Email address',
    });
    expect(typed.rows[0]?.email).toBe('typed@y.example');
    // A made-up name never takes one the file uses, or another made-up one.
    for (const header of [
      ['Email', 'Notes', 'Notes', 'Notes (2)'],
      ['Email', 'Notes (2)', 'Notes', 'Notes'],
      ['', 'Column 1 (2)', 'Column 1'],
      ['Column 2', '', '', 'Column 2'],
    ]) {
      const names = headerNames(header);
      expect(new Set(names).size).toBe(header.length);
      header.forEach((h, i) => {
        if (h.trim() !== '' && header.indexOf(h) === i) expect(names[i]).toBe(h.trim());
      });
    }
    const file = readLeadFile('Email,Notes,Notes,Notes (2)\na@x.example,n1,n2,n3', {
      notes: headerNames(['Email', 'Notes', 'Notes', 'Notes (2)'])[2] ?? '',
    });
    expect(file.rows[0]?.notes).toBe('n2');
    const blank = readLeadFile(',Name\nann@example.com,Ann', { email: 'Column 1' });
    expect(blank.header).toEqual(['Column 1', 'Name']);
    expect(blank.rows[0]).toMatchObject({ email: 'ann@example.com', name: 'Ann' });
  });

  it('refuses a file over its row limit before asking for its columns', () => {
    expect(() => readLeadFile('Contact\na\nb\nc', {}, 2)).toThrow(
      'The file has 3 rows: up to 2 go in at a time. Split it, and import each part.',
    );
    expect(() => readLeadFile('Contact\na\nb', {}, 2)).toThrow(/No column holds the email/);
  });
});

describe('lead rows (plan 11.1)', () => {
  const raw = (fields: Partial<RawLead>): RawLead => ({
    line: 2,
    email: '',
    name: '',
    formDate: '',
    channelUrl: '',
    notes: '',
    ...fields,
  });

  it('checks the address and normalizes it', () => {
    for (const ok of [
      'maya@example.com',
      'Maya.Streams+leads@Gmail.com',
      "o'neil@sub.example.co",
    ]) {
      expect({ ok, valid: isEmailSyntaxOk(ok) }).toEqual({ ok, valid: true });
    }
    for (const bad of [
      'maya',
      'maya@',
      '@x.com',
      'a b@x.com',
      'a..b@x.com',
      'a@x',
      'a@-x.com',
      '.a@x.com',
    ]) {
      expect({ bad, valid: isEmailSyntaxOk(bad) }).toEqual({ bad, valid: false });
    }
    const checked = checkLeadRow(raw({ email: ' Maya.Streams+leads@GMAIL.com ', name: 'Maya' }));
    expect(checked).toMatchObject({
      ok: true,
      lead: {
        email: 'maya.streams+leads@gmail.com',
        emailNormalized: 'mayastreams@gmail.com',
        domain: 'gmail.com',
        name: 'Maya',
      },
    });
    expect(checkLeadRow(raw({}))).toEqual({ ok: false, line: 2, reason: 'missing_email' });
    expect(checkLeadRow(raw({ email: 'not an address' }))).toEqual({
      ok: false,
      line: 2,
      reason: 'bad_syntax',
    });
  });

  it('reads ISO dates always, and slashed dates only with the file’s order', () => {
    expect(parseFormDate('2026-11-08')).toBe('2026-11-08');
    expect(parseFormDate('2026-11-08T14:03:22Z')).toBe('2026-11-08');
    expect(parseFormDate('11/8/2026')).toBeNull();
    expect(parseFormDate('11/8/2026 14:03:22', 'mdy')).toBe('2026-11-08');
    expect(parseFormDate('11/8/2026', 'dmy')).toBe('2026-08-11');
    expect(parseFormDate('2026-02-30')).toBeNull();
    expect(parseFormDate('yesterday', 'mdy')).toBeNull();
    const checked = checkLeadRow(raw({ email: 'a@x.com', formDate: '3/4/2026' }));
    expect(checked).toMatchObject({ ok: true, lead: { formDate: null } });
    expect(checked.ok && checked.lead.warnings).toEqual(['form date "3/4/2026" not understood']);
  });

  it('keeps a Twitch or YouTube channel link as https, from its column or the notes', () => {
    expect(channelUrlHint('twitch.tv/maya_plays')).toBe('https://twitch.tv/maya_plays');
    expect(channelUrlHint('http://www.youtube.com/@MayaPlays/')).toBe(
      'https://www.youtube.com/@MayaPlays',
    );
    expect(channelUrlHint('https://www.youtube.com/channel/UC1234567890abcdefghijkl')).toBe(
      'https://www.youtube.com/channel/UC1234567890abcdefghijkl',
    );
    expect(channelUrlHint('https://example.com/maya')).toBeNull();
    // A video, a category and a team page are no channel.
    for (const page of [
      'videos/2281234567',
      'videos',
      'Directory/category/just-chatting',
      'team/x',
    ])
      expect(channelUrlHint(`https://www.twitch.tv/${page}`), page).toBeNull();
    expect(
      channelUrlsInText('my vod twitch.tv/videos/2281, me: twitch.tv/maya_plays/clips'),
    ).toEqual(['https://twitch.tv/maya_plays']);
    expect(channelUrlHint('https://www.youtube.com/watch?v=abc')).toBeNull();
    expect(channelUrlInText('I stream at twitch.tv/maya_plays most nights')).toBe(
      'https://twitch.tv/maya_plays',
    );
    expect(channelUrlInText('nothing here')).toBeNull();
    const fromNotes = checkLeadRow(
      raw({ email: 'a@x.com', channelUrl: 'my site', notes: 'see youtube.com/@MayaPlays' }),
    );
    expect(fromNotes).toMatchObject({
      ok: true,
      lead: { channelUrlHint: 'https://youtube.com/@MayaPlays' },
    });
    expect(fromNotes.ok && fromNotes.lead.warnings).toEqual([
      '"my site" is not a Twitch or YouTube channel',
    ]);
  });
});

describe('the channel links in a text (plan 11.1, 11.3)', () => {
  it('are all found, each once, without what surrounds them', () => {
    expect(
      channelUrlsInText(
        'Twitch: twitch.tv/maya_plays, YouTube (https://www.youtube.com/@MayaPlays). ' +
          'Again: http://twitch.tv/maya_plays! Old one: youtube.com/c/MayaOld?',
      ),
    ).toEqual([
      'https://twitch.tv/maya_plays',
      'https://www.youtube.com/@MayaPlays',
      'https://youtube.com/c/MayaOld',
    ]);
  });

  it('are only channels at Twitch and YouTube themselves', () => {
    for (const text of [
      '',
      'my-twitch.tv/maya_plays',
      'https://twitch.tv.example/maya_plays',
      'https://eviltwitch.tv/maya_plays',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'twitch.tv',
      'maya at twitch',
    ]) {
      expect(channelUrlsInText(text), text).toEqual([]);
    }
  });

  it('are found in good time in a text made to be slow', () => {
    const started = performance.now();
    for (const unit of [')', 'youtube.com/c/', 'twitch.tv/', 'www.', '@', 'youtube.com/c/)']) {
      channelUrlsInText(`youtube.com/c/${unit.repeat(20_000 / unit.length)}a`);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('deciding each row (plan 11.1, design 7.2 CSV import)', () => {
  const text = [
    'email,name',
    'new@ok.com,New',
    ',No email',
    'nope,Bad',
    'New+again@ok.com,Repeat',
    'gone@ok.com,Suppressed',
    'streamer@ok.com,Creator',
    'lead@ok.com,Lead',
    'was@ok.com,Left',
    'who@nomail.example,No mail',
    'maybe@slow.example,Lookup failed',
  ].join('\n');
  const { rows } = readLeadFile(text);
  const known = {
    leads: new Set(['lead@ok.com']),
    creators: new Set(['streamer@ok.com']),
    left: new Set(['was@ok.com']),
    suppressed: new Set(['gone@ok.com']),
  };
  const mail = new Map([
    ['ok.com', 'ok' as const],
    ['nomail.example', 'no_mail' as const],
    ['slow.example', 'unknown' as const],
  ]);

  it('gives every row one outcome, with its line', () => {
    const decisions = decideLeads(rows, known, mail);
    expect(decisions.map((d) => [d.line, d.outcome])).toEqual([
      [2, 'new'],
      [3, 'missing_email'],
      [4, 'bad_syntax'],
      [5, 'duplicate_in_file'],
      [6, 'suppressed'],
      [7, 'already_a_creator'],
      [8, 'already_a_lead'],
      [9, 'left'],
      [10, 'bad_domain'],
      [11, 'new'],
    ]);
    expect(decisions[0]?.lead).toMatchObject({ email: 'new@ok.com', mxOk: true });
    // A failed lookup keeps the lead, marked, and says so.
    expect(decisions[9]?.lead).toMatchObject({ email: 'maybe@slow.example', mxOk: false });
    expect(decisions[9]?.warnings).toEqual(['mail check for slow.example failed; kept']);
    expect(countOutcomes(decisions)).toEqual({
      new: 2,
      missing_email: 1,
      bad_syntax: 1,
      duplicate_in_file: 1,
      already_a_lead: 1,
      already_a_creator: 1,
      left: 1,
      suppressed: 1,
      bad_domain: 1,
    });
  });

  it('asks about each address once, and checks mail only for rows that could still be new', () => {
    expect(addressesToLookUp(rows)).toEqual([
      'new@ok.com',
      'gone@ok.com',
      'streamer@ok.com',
      'lead@ok.com',
      'was@ok.com',
      'who@nomail.example',
      'maybe@slow.example',
    ]);
    expect(domainsToCheck(rows, known)).toEqual(['ok.com', 'nomail.example', 'slow.example']);
    // A file whose ok.com rows are all known needs no ok.com lookup.
    const allKnown = readLeadFile('email\ngone@ok.com\nlead@ok.com\nwas@ok.com\n').rows;
    expect(domainsToCheck(allKnown, known)).toEqual([]);
  });
});
