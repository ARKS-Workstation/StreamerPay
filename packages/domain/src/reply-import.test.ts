import { describe, expect, it } from 'vitest';

import { CsvError } from './csv';
import {
  asksToStop,
  csvReplies,
  linkInReply,
  namedChannelUrl,
  replySorter,
  type OldReply,
  type ReplyingLead,
} from './reply-import';

const reply = (over: Partial<OldReply> = {}): OldReply => ({
  at: 1,
  from: 'maya@streams.example',
  sentAt: null,
  subject: 'Re: Thanks for signing up',
  text: 'Hi!',
  whole: false,
  automatic: null,
  ...over,
});

describe('a CSV export of old replies (plan 11.1 step 4)', () => {
  it('finds who wrote what under the headers mail programs use', () => {
    const outlook = `Subject,Body,From: (Name),From: (Address),From: (Type),To: (Name)
Re: Thanks,"Hi, it’s twitch.tv/maya_plays

On Mon, Nov 9, 2026 at 10:00 AM The Company <hello@company.example> wrote:
> Please send us the link to your channel: twitch.tv/yourname",Maya,Maya@Streams.example,SMTP,The Company`;
    expect(csvReplies(outlook)).toEqual([
      reply({
        at: 2,
        subject: 'Re: Thanks',
        text: 'Hi, it’s twitch.tv/maya_plays',
      }),
    ]);

    const [sheet] = csvReplies(
      'Date,From,Subject,Message\n2026-11-09T10:00:00Z,"Maya P. <maya@streams.example>",Re: x,yes',
    );
    expect(sheet).toMatchObject({
      from: 'maya@streams.example',
      sentAt: new Date('2026-11-09T10:00:00Z'),
      text: 'yes',
    });
  });

  it('takes the columns it is told', () => {
    const file = 'Who,What\nmaya@streams.example,hello\nnobody,hello';
    expect(
      csvReplies(file, { from: 'Who', text: 'What' }).map(({ at, from }) => [at, from]),
    ).toEqual([
      [2, 'maya@streams.example'],
      [3, null],
    ]);
    expect(() => csvReplies(file, { from: 'Sender' })).toThrow('No column is headed "Sender".');
  });

  it('says what a file lacks', () => {
    expect(() => csvReplies('')).toThrow('The file is empty.');
    expect(() => csvReplies('Subject,Body\nx,y')).toThrow('No column holds the sender’s address.');
    expect(() => csvReplies('From,Subject\nx,y')).toThrow('No column holds what they wrote.');
    expect(() => csvReplies('From,Body\n"x,y')).toThrow(CsvError);
  });
});

describe('what an old reply says', () => {
  it('has the first channel link they wrote, in the text or else the subject', () => {
    expect(linkInReply(reply({ text: 'https://twitch.tv/maya and youtube.com/@maya' }))).toBe(
      'https://twitch.tv/maya',
    );
    expect(linkInReply(reply({ subject: 'twitch.tv/maya', text: 'here you go' }))).toBe(
      'https://twitch.tv/maya',
    );
    expect(linkInReply(reply({ text: 'maya_plays on twitch' }))).toBeNull();
  });

  it('leaves out the links of our own email, when nothing else is left of it', () => {
    const ours = '> Send us your link, such as twitch.tv/yourname\n>> or youtube.com/@you';
    expect(linkInReply(reply({ text: ours, whole: true }))).toBeNull();
    expect(linkInReply(reply({ text: `${ours}\ntwitch.tv/maya`, whole: true }))).toBe(
      'https://twitch.tv/maya',
    );
  });

  it('may ask us to stop, in the words that count in any reply', () => {
    for (const text of ['Unsubscribe', 'please don’t email me again', 'no me escriban más'])
      expect(asksToStop(reply({ text })), text).toBe(true);
    for (const text of ['I can’t stop watching horror', 'please don’t remove me', 'twitch.tv/stop'])
      expect(asksToStop(reply({ text })), text).toBe(false);
  });
});

describe('a channel that the model names', () => {
  const text =
    'Hey! On twitch I’m maya_plays, and Maya.Plays on YouTube. My cat is called Ada-Lou.';

  it('becomes a link when they wrote the name', () => {
    expect(namedChannelUrl({ platform: 'twitch', name: 'maya_plays' }, text)).toBe(
      'https://www.twitch.tv/maya_plays',
    );
    expect(namedChannelUrl({ platform: 'youtube', name: '@Maya.Plays' }, text)).toBe(
      'https://www.youtube.com/@Maya.Plays',
    );
    // The way the model writes it, whatever the case of the reply's, and at the end of a sentence.
    expect(namedChannelUrl({ platform: 'youtube', name: 'ada-lou' }, text)).toBe(
      'https://www.youtube.com/@ada-lou',
    );
  });

  it('is nothing when they did not, or when no channel can have that name', () => {
    for (const [platform, name] of [
      ['twitch', 'mayaplays'],
      ['twitch', 'maya'],
      ['twitch', 'plays'],
      ['twitch', 'Maya.Plays'],
      ['twitch', 'on'],
      ['twitch', 'maya_plays, and Maya.Plays'],
      ['youtube', '../maya'],
      ['youtube', ''],
      ['none', 'maya_plays'],
    ] as const) {
      expect(namedChannelUrl({ platform, name }, text), name).toBeNull();
    }
  });
});

describe('what becomes of each old reply', () => {
  const leads: Record<string, ReplyingLead> = Object.fromEntries(
    ['maya', 'bo', 'cy', 'linked', 'joined', 'left'].map((name) => [
      `${name}@streams.example`,
      {
        leadId: name,
        hasLink: name === 'linked',
        joined: name === 'joined',
        suppressed: name === 'left',
      },
    ]),
  );
  const sorted = (...replies: Partial<OldReply>[]) => {
    const sorter = replySorter((email) => leads[email]);
    replies.forEach((over, i) => sorter.add(reply({ at: i + 1, ...over })));
    return sorter.done();
  };
  const outcomes = (...replies: Partial<OldReply>[]) =>
    sorted(...replies).rows.map(({ outcome }) => outcome);

  it('gives a lead the link they wrote, and never makes a lead of a stranger', () => {
    const { rows, toRead } = sorted(
      { text: 'twitch.tv/maya' },
      { from: 'someone@streams.example', text: 'twitch.tv/someone' },
      { from: null, text: 'twitch.tv/nobody' },
    );
    expect(rows).toEqual([
      {
        at: 1,
        email: 'maya@streams.example',
        outcome: 'link',
        leadId: 'maya',
        url: 'https://twitch.tv/maya',
        by: 'search',
      },
      { at: 2, email: 'someone@streams.example', outcome: 'not_a_lead' },
      { at: 3, email: null, outcome: 'unreadable' },
    ]);
    expect(toRead).toEqual([]);
  });

  it('leaves alone who has a link, signed up or gets no mail from us', () => {
    const text = 'twitch.tv/maya';
    expect(
      outcomes(
        { from: 'linked@streams.example', text },
        { from: 'joined@streams.example', text },
        { from: 'left@streams.example', text },
      ),
    ).toEqual(['has_link', 'already_a_creator', 'suppressed']);
  });

  it('reads no program’s message, unless a list’s headers are all that a lead’s has', () => {
    const text = 'twitch.tv/maya';
    expect(
      outcomes(
        { automatic: 'auto_reply', text: 'I am away. twitch.tv/maya' },
        { automatic: 'bounce', text },
        { from: 'news@shop.example', automatic: 'list', text },
        { from: 'bo@streams.example', automatic: 'list', text },
      ),
    ).toEqual(['automatic', 'automatic', 'automatic', 'link']);
  });

  it('takes the newest link of one person, by the time or else by the place in the file', () => {
    const [monday, friday] = [new Date('2026-11-09'), new Date('2026-11-13')];
    const newest = { text: 'Sorry, it’s twitch.tv/maya_plays' };
    const older = { text: 'twitch.tv/maya' };
    expect(outcomes(older, newest, { text: 'Thanks!' })).toEqual([
      'other_reply',
      'link',
      'other_reply',
    ]);
    expect(
      sorted({ ...newest, sentAt: friday }, { ...older, sentAt: monday }).rows.map(
        ({ url }) => url,
      ),
    ).toEqual(['https://twitch.tv/maya_plays', undefined]);
    // One without a time: the file's order decides.
    expect(outcomes({ ...newest, sentAt: friday }, older)).toEqual(['other_reply', 'link']);
  });

  it('lets a request to stop count over any link, and over one we have', () => {
    expect(
      outcomes({ text: 'Please remove me from your list' }, { text: 'twitch.tv/maya' }),
    ).toEqual(['stop', 'other_reply']);
    expect(outcomes({ from: 'linked@streams.example', text: 'stop emailing me' })).toEqual([
      'stop',
    ]);
  });

  it('hands over what the search cannot read: three replies of a lead at most, newest first', () => {
    const { rows, toRead } = sorted(
      { text: 'one' },
      { text: 'two' },
      { from: 'bo@streams.example', text: 'I’m bo_live on twitch' },
      { text: '' },
      { text: 'three' },
      { text: 'four' },
      { from: 'cy@streams.example', text: '' },
      { from: 'someone@streams.example', text: 'I’m someone on twitch' },
    );
    expect(toRead.map((theirs) => theirs.map(({ text }) => text))).toEqual([
      ['four', 'three', 'two'],
      ['I’m bo_live on twitch'],
    ]);
    // The rows are the same ones, so what is read there shows here.
    if (toRead[1]?.[0]) toRead[1][0].row.outcome = 'link';
    expect(rows.map(({ outcome }) => outcome)).toEqual([
      'no_link',
      'no_link',
      'link',
      'no_link',
      'no_link',
      'no_link',
      'no_link',
      'not_a_lead',
    ]);
  });
});
