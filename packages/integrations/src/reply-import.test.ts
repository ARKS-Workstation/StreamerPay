import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { terms } from '@sp/config';
import { ReplyImportError, type OldReply, type ReplyingLead } from '@sp/domain';
import { describe, expect, it } from 'vitest';

import { claudeClient } from './claude';
import { claudeMessage, claudeStub, named, type StubAnswer } from './fixtures/claude';
import { csvFileReplies, mboxReplies, previewReplyImport, startsLikeMbox } from './reply-import';

const eml = (name: string) =>
  readFileSync(join(import.meta.dirname, 'fixtures', 'inbound', `${name}.eml`));

/** An mbox file as programs write it: their own first line, a blank one after each message. */
const mbox = (...messages: (string | Buffer)[]) =>
  Buffer.concat(
    messages.flatMap((message, i) => [
      Buffer.from(
        [
          'From 1781234567890123456@xxx Mon Nov 09 10:11:12 +0000 2026\n',
          'From - Tue Nov 10 10:11:12 2026\r\n',
          'From maya@streams.example Wed Nov 11 10:11:12 2026\n',
        ][i % 3] ?? '',
      ),
      Buffer.from(message),
      Buffer.from('\n\n'),
    ]),
  );
const mail = (from: string, text: string, headers = '') =>
  `From: ${from}\nTo: hello@company.example\nSubject: Re: Thanks\n${headers}\n${text}\n`;

const all = async (replies: AsyncIterable<OldReply>) => {
  const list: OldReply[] = [];
  for await (const reply of replies) list.push(reply);
  return list;
};

describe('a mailbox export (plan 11.1 step 4)', () => {
  it('is an mbox by its first line', () => {
    expect(startsLikeMbox(mbox(mail('a@b.example', 'x')))).toBe(true);
    expect(startsLikeMbox(Buffer.from('From,Body\na@b.example,x'))).toBe(false);
    expect(startsLikeMbox(Buffer.alloc(0))).toBe(false);
  });

  it('gives each message, who wrote it, when, and their words without the history', async () => {
    const replies = await all(
      mboxReplies([
        mbox(eml('gmail-quoted'), eml('html-only'), eml('out-of-office'), eml('bounce')),
      ]),
    );
    expect(replies.map(({ at, from, automatic }) => [at, from, automatic])).toEqual([
      [1, expect.stringContaining('@') as string, null],
      [2, expect.stringContaining('@') as string, null],
      [3, expect.stringContaining('@') as string, 'auto_reply'],
      [4, expect.stringContaining('@') as string, 'bounce'],
    ]);
    expect(replies[0]?.sentAt).toBeInstanceOf(Date);
    expect(replies.map(({ text }) => text).join('\n')).not.toMatch(/wrote:/);
  });

  it('reads the same messages however the file is cut on its way in', async () => {
    const file = mbox(
      mail(
        'maya@streams.example',
        'Grüße, twitch.tv/maya',
        'Content-Type: text/plain; charset=utf-8\n',
      ),
      // In the file, a line of the text that starts with "From " has one ">" more in front.
      mail('bo@streams.example', '>From what I see it’s fun.\n>>From here on:\ntwitch.tv/bo'),
    );
    const whole = await all(mboxReplies([file]));
    expect(whole.map(({ from, text }) => [from, text])).toEqual([
      ['maya@streams.example', 'Grüße, twitch.tv/maya'],
      ['bo@streams.example', 'From what I see it’s fun.\n>From here on:\ntwitch.tv/bo'],
    ]);
    async function* bytes(size: number) {
      for (let i = 0; i < file.length; i += size) yield file.subarray(i, i + size);
    }
    for (const size of [1, 7, 64]) expect(await all(mboxReplies(bytes(size)))).toEqual(whole);
  });

  it('is not held up by one message: a huge one, a broken one, one from nobody', async () => {
    const nested = Array.from(
      { length: 60 },
      (_, i) => `--b${i}\nContent-Type: multipart/mixed; boundary=b${i + 1}\n\n`,
    );
    const replies = await all(
      mboxReplies([
        mbox(
          mail('maya@streams.example', `twitch.tv/maya\n\n${'x'.repeat(70)}\n`.repeat(200_000)),
          mail(
            'deep@streams.example',
            nested.join(''),
            'Content-Type: multipart/mixed; boundary=b0\n',
          ),
          mail('Undisclosed', 'hello'),
          mail('bo@streams.example', 'twitch.tv/bo'),
        ),
      ]),
    );
    expect(replies.map(({ at, from }) => [at, from])).toEqual([
      [1, 'maya@streams.example'],
      [2, null],
      [3, null],
      [4, 'bo@streams.example'],
    ]);
    expect(replies[0]?.text.length).toBeLessThanOrEqual(20_000);
  });

  it('may be a CSV, in UTF-8 or as Outlook writes it', () => {
    const file = 'From,Body\nmaya@streams.example,Ne m’écrivez plus';
    const [utf8] = csvFileReplies(Buffer.from(file));
    // 0x92 and 0xE9: the apostrophe and the "é" of Windows-1252.
    const [windows] = csvFileReplies(Buffer.from(file.replace('’', '\u{92}'), 'latin1'));
    expect(utf8?.text).toBe('Ne m’écrivez plus');
    expect(windows).toEqual(utf8);
    expect(() => csvFileReplies(Buffer.from('a,b\n1,2'))).toThrow(ReplyImportError);
    const other = Buffer.from('a,b\nmaya@streams.example,hi');
    expect(csvFileReplies(other, { from: 'a', text: 'b' })).toHaveLength(1);
  });
});

describe('what an import finds in it', () => {
  const lead = (email: string): ReplyingLead | undefined =>
    email.startsWith('stranger')
      ? undefined
      : { leadId: email, hasLink: false, joined: false, suppressed: false };
  const from = (email: string, text: string, at = 1): OldReply => ({
    at,
    from: `${email}@streams.example`,
    sentAt: null,
    subject: '',
    text,
    whole: false,
    automatic: null,
  });
  const withClaude = (answer: StubAnswer | ((text: string) => StubAnswer)) => {
    const { fetch, requests } = claudeStub((request) => {
      if (typeof answer !== 'function') return answer;
      const [data] = request.body.messages as { content: string }[];
      return answer((JSON.parse(data?.content ?? '{}') as { reply: string }).reply);
    });
    const claude = claudeClient({
      apiKey: 'sk-ant-fixture-key',
      model: terms.ai_model,
      fetch,
      log: () => undefined,
    });
    return { claude, requests };
  };

  it('asks the model only about a lead’s reply in which the search finds no link', async () => {
    const { claude, requests } = withClaude((text) =>
      claudeMessage(named(text.includes('maya_plays') ? {} : { platform: 'none', name: '' })),
    );
    const { rows, problem } = await previewReplyImport(
      [
        from('bo', 'twitch.tv/bo_live'),
        from('stranger', 'I am stranger_live on twitch', 2),
        from('maya', 'maya_plays on twitch', 3),
        from('cy', 'What was this about?', 4),
        from('ada', 'stop emailing me', 5),
      ],
      { leadOf: lead, claude },
    );
    expect(problem).toBeNull();
    expect(rows.map(({ outcome, url, by }) => [outcome, url, by])).toEqual([
      ['link', 'https://twitch.tv/bo_live', 'search'],
      ['not_a_lead', undefined, undefined],
      ['link', 'https://www.twitch.tv/maya_plays', 'model'],
      ['no_link', undefined, undefined],
      ['stop', undefined, undefined],
    ]);
    expect(requests).toHaveLength(2);
  });

  it('reads the older replies of a lead until one names a channel', async () => {
    const { claude, requests } = withClaude((text) =>
      claudeMessage(
        named(text.includes('maya_plays') ? { confidence: 'low' } : { platform: 'none' }),
      ),
    );
    const { rows } = await previewReplyImport(
      [
        from('maya', 'Oldest', 1),
        from('maya', 'maya_plays on twitch', 2),
        from('maya', 'Any news?', 3),
      ],
      { leadOf: lead, claude },
    );
    expect(rows.map(({ outcome }) => outcome)).toEqual(['other_reply', 'link', 'other_reply']);
    expect(rows[1]).toMatchObject({ by: 'model', unsure: true });
    expect(requests).toHaveLength(2);
  });

  it('says which replies nobody read: no key, no answer, no time, or too many', async () => {
    const replies = Array.from({ length: 20 }, (_, i) => from(`lead${i}`, 'maya_plays', i + 1));
    const count = (rows: { outcome: string }[], outcome: string) =>
      rows.filter((row) => row.outcome === outcome).length;

    const without = await previewReplyImport(replies, { leadOf: lead, claude: null });
    expect(count(without.rows, 'unread')).toBe(20);
    expect(without.problem).toBeNull();

    // Declined for one reply is no reason to stop reading the others.
    const refused = withClaude(claudeMessage('', { content: [], stop_reason: 'refusal' }));
    const declined = await previewReplyImport(replies, { leadOf: lead, claude: refused.claude });
    expect(count(declined.rows, 'unread')).toBe(20);
    expect(declined.problem).toBeNull();
    expect(refused.requests).toHaveLength(20);

    // An API that refuses our key is one: nothing more is asked, and what was read stays.
    let asked = 0;
    const broken = withClaude(() => {
      asked += 1;
      return asked <= 3 ? claudeMessage(named()) : { status: 401, type: 'authentication_error' };
    });
    const stopped = await previewReplyImport(replies, { leadOf: lead, claude: broken.claude });
    expect(stopped.problem).toMatch(/^The Claude API answered 401 \(authentication_error\)/);
    expect(count(stopped.rows, 'link')).toBe(3);
    expect(count(stopped.rows, 'unread')).toBe(17);
    // Those that were under way with the first refusal, and none after it.
    expect(asked).toBeLessThanOrEqual(9);

    const some = withClaude(claudeMessage(named()));
    const budgeted = await previewReplyImport(replies, {
      leadOf: lead,
      claude: some.claude,
      budget: { leads: 5, ms: 60_000 },
    });
    expect(some.requests).toHaveLength(5);
    expect(count(budgeted.rows, 'link')).toBe(5);
    expect(count(budgeted.rows, 'unread')).toBe(15);
  });

  it('stops asking when its time is up, and keeps what it has', async () => {
    let asked = 0;
    const claude = claudeClient({
      apiKey: 'sk-ant-fixture-key',
      model: terms.ai_model,
      log: () => undefined,
      fetch: (_input, init) => {
        asked += 1;
        if (asked <= 2) return Promise.resolve(Response.json(claudeMessage(named())));
        // The rest never answers.
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
        });
      },
    });
    const { rows, problem } = await previewReplyImport(
      Array.from({ length: 12 }, (_, i) => from(`lead${i}`, 'maya_plays', i + 1)),
      { leadOf: lead, claude, budget: { leads: 12, ms: 150 } },
    );
    expect(problem).toBeNull();
    expect(rows.filter(({ outcome }) => outcome === 'link')).toHaveLength(2);
    expect(rows.filter(({ outcome }) => outcome === 'unread')).toHaveLength(10);
  });
});
