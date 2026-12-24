import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

import { terms } from '@sp/config';
import { migrate, sealReplyWords, type FiledReply } from '@sp/db';
import {
  generateKeyEntry,
  parseKeyring,
  REPLY_CATEGORIES,
  REPLY_STAGES,
  uuidv7,
  type ReplyClassification,
} from '@sp/domain';
import { claudeClient, classifyReply } from '@sp/integrations';
import { claudeStub, sorted, claudeMessage } from '@sp/integrations/fixtures/claude';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { recordedApi } from './recorded';
import { evalReplies } from './run';
import { judge, score, type Judged } from './score';
import { answerRecord, answersFile, readAnswers, readSet, type SetReply } from './set';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, '..', 'fixtures', name), 'utf8');
const set = readSet(fixture('replies.jsonl'));
const answers = readAnswers(fixture('answers.jsonl'));

const client = (fetch: typeof globalThis.fetch) =>
  claudeClient({ apiKey: 'none', model: terms.ai_model, fetch, log: () => undefined });
const recorded = () => client(recordedApi(set, answers));

const said = (over: Partial<ReplyClassification> = {}): ReplyClassification => ({
  category: 'interested',
  channel_urls: [],
  question_topics: [],
  confidence: 'high',
  needs_human: false,
  summary: 'Wants to join.',
  ...over,
});

describe('the labelled set (plan 15, M1b exit)', () => {
  it('has at least 50 replies, of every category and from every stage', () => {
    expect(set.length).toBeGreaterThanOrEqual(50);
    for (const category of REPLY_CATEGORIES) {
      expect(set.filter((reply) => reply.category === category).length, category).toBeGreaterThan(
        5,
      );
    }
    expect(new Set(set.map(({ stage }) => stage))).toEqual(new Set(REPLY_STAGES));
  });

  it('has an answer recorded for each, and for nothing else', () => {
    expect(answers.map(({ id }) => id)).toEqual(set.map(({ id }) => id));
  });

  it('names the line that does not fit', () => {
    const line = JSON.stringify({
      id: 'a',
      category: 'other',
      stage: 'invited',
      subject: 'x',
      reply: 'y',
    });
    expect(readSet(`${line}\n\n`)).toEqual([
      {
        id: 'a',
        category: 'other',
        stage: 'invited',
        subject: 'x',
        text: 'y',
        channels: [],
        founder: null,
      },
    ]);
    expect(() => readSet(`${line}\n{`)).toThrow('line 2: not JSON');
    expect(() => readSet(`${line}\n${line}`)).toThrow('line 2: a second "a"');
    expect(() => readSet(line.replace('other', 'spam'))).toThrow(/^line 1: category: /);
    expect(() => readSet(line.replace('"y"', '""'))).toThrow(/^line 1: reply: /);
    expect(() => readSet(line.replace('"id"', '"name"'))).toThrow(/^line 1: /);
  });
});

describe('the eval of how replies are sorted (plan 11.3, 15; P23)', () => {
  it('prints the agreement per category and overall, and what the mistakes would do', async () => {
    const result = await evalReplies({ claude: recorded(), answers: 'recorded', set });
    expect(result).toMatchObject({ agreed: 65, of: 69, passed: true });
    expect(result.report).toMatchInlineSnapshot(`
      "Replies sorted: 69. Answers: recorded.

      Filed as labelled
        Interested            12 of 12    100.0%
        Question              13 of 13    100.0%
        Sent their channel     7 of 8      87.5%
        Not a streamer         6 of 7      85.7%
        Wants no more mail    11 of 11    100.0%
        Hostile                5 of 6      83.3%
        Automatic reply        6 of 6     100.0%
        Something else         5 of 6      83.3%
        All                   65 of 69     94.2%   enough: 90% is needed

      Filed otherwise
        channel-by-name    Sent their channel -> Interested (medium), and no founder sees it
        not-streamer-quit  Not a streamer -> Wants no more mail (high), and no founder sees it
        hostile-threat     Hostile -> no answer (Claude declined to answer)
        other-greeting     Something else -> Interested (low)

      Mistakes that no founder would see: 2 (channel-by-name, not-streamer-quit).
      Replies that only a founder may deal with: 9 of 9 reach one.
      Channel links read right: 7 of 7."
    `);
  });

  it('asks as the worker does: the reply, its subject and the stage, once each', async () => {
    const { fetch, requests } = claudeStub(claudeMessage(sorted()));
    await evalReplies({ claude: client(fetch), answers: 'a stub', set });
    expect(requests).toHaveLength(set.length);
    const asked = requests.map(
      ({ body }) =>
        JSON.parse((body.messages as { content: string }[])[0]?.content ?? '{}') as object,
    );
    expect(asked).toEqual(
      expect.arrayContaining(
        set.map(({ stage, subject, text }) => ({ stage, subject, reply: text })),
      ),
    );
    expect(new Set(requests.map(({ body }) => body.model))).toEqual(new Set([terms.ai_model]));
  });

  it('replays nothing for a request that says more than that, or something else', async () => {
    const [reply] = set;
    if (!reply) throw new Error('the set is empty');
    const { text, subject, stage } = reply;
    await expect(classifyReply(recorded(), { text, subject, stage })).resolves.toMatchObject({
      status: 'answered',
    });
    await expect(
      classifyReply(recorded(), { text, subject, stage: 'closed' }),
    ).rejects.toMatchObject({ status: 400 });
    const fetch = recordedApi(set, answers);
    const more = { stage, subject, reply: text, email: 'person@streams.example' };
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      body: JSON.stringify({ messages: [{ role: 'user', content: JSON.stringify(more) }] }),
    });
    expect(response.status).toBe(400);
  });

  it('gives no score when the API stops answering, and asks no more', async () => {
    let calls = 0;
    const { fetch } = claudeStub(() => {
      calls += 1;
      // One request fails; whoever still asked would get an answer.
      return calls === 4 ? { status: 400, type: 'invalid_request_error' } : claudeMessage(sorted());
    });
    await expect(
      evalReplies({ claude: client(fetch), answers: 'a stub', set }),
    ).rejects.toMatchObject({
      name: 'EvalStopped',
      message: expect.stringMatching(
        /^No score: stopped at [a-z-]+, after \d answers\. The Claude API answered 400 \(invalid_request_error\)/,
      ) as string,
    });
    // Those that were under way, and none after them.
    await setTimeout(100);
    expect(calls).toBeLessThanOrEqual(8);
  });

  it('asks for the first answer alone, since it writes the cache, and then a few at once', async () => {
    const { fetch } = claudeStub(() => claudeMessage(sorted()));
    let underWay = 0;
    const seen: number[] = [];
    const counted: typeof fetch = async (...request) => {
      underWay += 1;
      seen.push(underWay);
      await setTimeout(5);
      underWay -= 1;
      return fetch(...request);
    };
    await evalReplies({ claude: client(counted), answers: 'a stub', set: set.slice(0, 13) });
    expect(seen).toHaveLength(13);
    expect(seen.slice(0, 2)).toEqual([1, 1]);
    expect(Math.max(...seen)).toBe(4);
  });

  it('writes the answers down as they came, to be replayed', async () => {
    const { answers: given } = await evalReplies({ claude: recorded(), answers: 'recorded', set });
    const file = answersFile(given.map(({ id, answer }) => answerRecord(id, answer)));
    expect(readAnswers(file)).toEqual(answers);
  });
});

describe('the score', () => {
  const reply = (over: Partial<SetReply> = {}): SetReply => ({
    id: 'a',
    category: 'interested',
    stage: 'invited',
    subject: '',
    text: '',
    channels: [],
    founder: null,
    ...over,
  });
  const answered = (
    over: Partial<ReplyClassification> = {},
    founder: 'low_confidence' | null = null,
  ) => ({ status: 'answered', model: 'm', output: said(over), founder }) as const;

  it('is enough from nine in ten on, and never for nothing', () => {
    const of = (right: number, wrong: number) =>
      score([
        ...Array.from({ length: right }, () => judge(reply(), answered())),
        ...Array.from({ length: wrong }, () => judge(reply(), answered({ category: 'other' }))),
      ]).passed;
    expect(of(9, 1)).toBe(true);
    expect(of(89, 11)).toBe(false);
    expect(of(0, 0)).toBe(false);
  });

  it('counts no answer as a wrong one that a founder sees', () => {
    const judged = judge(reply(), { status: 'unanswered', model: 'm', founder: 'cut_off' });
    expect(judged).toMatchObject({ said: null, how: "Claude's answer was cut off", seen: true });
    expect(score([judged])).toMatchObject({ agreed: 0, of: 1, silent: [] });
  });

  it('says which mistakes nobody would notice: those that code acts on', () => {
    const silent = (judged: Judged) => score([judged]).silent.length === 1;
    const closed = answered({ category: 'not_a_streamer' });
    expect(silent(judge(reply(), closed))).toBe(true);
    // A founder sees what the model doubts, what its category leaves to them, and any reply of a
    // streamer who has signed up.
    expect(silent(judge(reply(), answered({ category: 'not_a_streamer' }, 'low_confidence')))).toBe(
      false,
    );
    expect(silent(judge(reply(), answered({ category: 'question' })))).toBe(false);
    expect(silent(judge(reply({ stage: 'signed_up' }), closed))).toBe(false);
    // Filed right, and still a founder's to deal with.
    const young = reply({ founder: 'is 15' });
    expect(silent(judge(young, answered()))).toBe(true);
    expect(silent(judge(young, answered({ needs_human: true }, 'low_confidence')))).toBe(false);
    expect(silent(judge(reply(), answered()))).toBe(false);
  });

  it('compares the channel links where the label has them', () => {
    const channels = ['https://twitch.tv/maya'];
    const labelled = reply({ channels });
    expect(judge(labelled, answered({ channel_urls: channels })).channels).toBe(true);
    expect(judge(labelled, answered()).channels).toBe(false);
    expect(judge(reply(), answered({ channel_urls: channels })).channels).toBeNull();
  });
});

describe('the replies that founders filed (P23)', () => {
  const filed = (id: string, over: Partial<FiledReply> = {}): FiledReply => ({
    id,
    category: 'question',
    stage: 'invited',
    subject: 'Re: About the revenue',
    text: 'A private sentence',
    said: { model: 'an-older-model', output: said({ category: 'question' }) },
    ...over,
  });
  const theirs = {
    replies: [filed('one'), filed('two', { category: 'hostile' }), filed('three', { said: null })],
    unopened: 1,
  };

  it('are read again by the model, with the set', async () => {
    const { fetch, requests } = claudeStub(claudeMessage(sorted({ category: 'question' })));
    const result = await evalReplies({
      claude: client(fetch),
      answers: 'a stub',
      set: set.slice(0, 2),
      filed: theirs,
    });
    expect(requests).toHaveLength(5);
    expect(result.of).toBe(5);
    expect(result.categories).toMatchObject({
      question: { agreed: 2, of: 2 },
      hostile: { agreed: 0, of: 1 },
    });
    // Only the set's answers are written down: these replies are kept nowhere but in the database.
    expect(result.answers).toHaveLength(2);
    expect(result.report).toContain('Filed by founders: 3 of these.');
    expect(result.report).toContain('Left out: 1, sealed with a key that is not in SEALING_KEYS.');
    expect(result.report).not.toContain('private');
  });

  it('are compared with what the model said when they came, when it is not asked', async () => {
    const api = recordedApi(set, answers);
    let calls = 0;
    const counted: typeof fetch = (...call) => {
      calls += 1;
      return api(...call);
    };
    const result = await evalReplies({
      claude: client(counted),
      answers: 'recorded',
      set,
      filed: theirs,
      asFiled: true,
    });
    expect(calls).toBe(set.length);
    expect(result).toMatchObject({ agreed: 66, of: 71 });
    expect(result.report).toContain('  two                Hostile -> Question (high)\n');
    expect(result.report).toContain('Filed by founders: 2 of these.');
    expect(result.report).toContain('Left out: 1, never sorted by the model.');
  });
});

describe('pnpm eval:replies', () => {
  const db = useTestDatabase();
  const keys = generateKeyEntry(1);
  beforeAll(async () => {
    await migrate(db.url);
    const id = uuidv7();
    const words = {
      subject: 'Re: About the revenue',
      text: 'A private sentence',
      whole: false,
      attachments: 0,
      quotedFor: [],
    };
    const sealing = parseKeyring(keys, { min: 32, max: 32 }, 'SEALING_KEYS');
    const sealed = sealReplyWords(sealing, id, words);
    await db.sql`
      INSERT INTO inbound_replies (id, sender, provider_message_id, body_encrypted,
        body_key_version, model, classification, human_label, settled_at)
      VALUES (${id}, 'person@streams.example', 'test:1', ${sealed.ciphertext}, ${sealed.keyVersion},
        'a-model', ${db.sql.json({ ...said() })}, 'interested', now())
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);

  /** Runs the command as an operator does, without a key. */
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const {
      ANTHROPIC_API_KEY: _key,
      DATABASE_URL: _url,
      SEALING_KEYS: _keys,
      ...rest
    } = process.env;
    try {
      const { stdout } = await promisify(execFile)('pnpm', ['--silent', 'eval:replies', ...args], {
        cwd: ROOT,
        env: { ...rest, ...env },
      });
      return { code: 0, out: stdout };
    } catch (error) {
      const failed = error as { code: number; stdout: string; stderr: string };
      return { code: failed.code, out: failed.stdout + failed.stderr };
    }
  };

  it('scores the recorded answers without a key, as CI does', { timeout: 30_000 }, async () => {
    const { code, out } = await run(['--mock']);
    expect(code).toBe(0);
    expect(out).toMatch(/^Replies sorted: 69\. Answers: recorded \(by hand\)\.\n/);
    expect(out).toContain('65 of 69     94.2%   enough: 90% is needed');
  });

  it('adds the replies that founders filed', { timeout: 30_000 }, async () => {
    const { code, out } = await run(['--mock', '--from-db'], {
      APP_ENV: 'test',
      DATABASE_URL: db.url,
      SEALING_KEYS: keys,
    });
    expect(code).toBe(0);
    expect(out).toContain('66 of 70');
    expect(out).toContain('Filed by founders: 1 of these.');
    expect(out).not.toContain('private');
  });

  it('says what it needs, and never scores without it', { timeout: 60_000 }, async () => {
    const [noKey, both, noDatabase] = await Promise.all([
      run([]),
      run(['--mock', '--record']),
      run(['--mock', '--from-db'], { APP_ENV: 'test' }),
    ]);
    expect(noKey.out).toMatch(/^ANTHROPIC_API_KEY is not set\. --mock runs without one\.\n/);
    expect(both.out).toMatch(/^--record keeps what the model says/);
    expect(noDatabase.out).toContain('- DATABASE_URL is missing');
    for (const { code, out } of [noKey, both, noDatabase]) {
      expect(code).toBe(2);
      expect(out).not.toContain('Replies sorted');
    }
  });
});
