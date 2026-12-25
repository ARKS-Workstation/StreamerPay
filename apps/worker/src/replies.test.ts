import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { terms } from '@sp/config';
import {
  migrate,
  openReplyWords,
  recipientState,
  REPLY_CLASSIFY_JOB,
  REPLY_CLASSIFY_POLICY,
  type ReplyWords,
  type TransactionalQueue,
} from '@sp/db';
import {
  createLogger,
  parseKeyring,
  sendPolicy,
  unsubscribeLinks,
  unsubscribeToken,
} from '@sp/domain';
import { claudeClient, fixtureInbox, type InboundSource } from '@sp/integrations';
import { claudeStub } from '@sp/integrations/fixtures/claude';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { replyIntakeJob, takeReplies, type ReplyIntakeDeps } from './replies';
import { replyClassifyJob } from './reply-classify';

const NOW = new Date('2026-11-05T10:00:00Z');
const SERVER = 'mx.streamerpay.example';
const receivedAt = new Date('2026-11-05T09:59:00Z');

/** The raw messages `@sp/integrations` reads in its own tests. */
const fixture = (name: string) => ({
  raw: readFileSync(
    new URL(`../../../packages/integrations/src/fixtures/inbound/${name}.eml`, import.meta.url),
  ),
  receivedAt,
});
const message = (from: string, text: string) => ({
  raw: `From: ${from}\r\nSubject: Re: Hi\r\n\r\n${text}`,
  receivedAt,
});

describe('taking in replies (plan 11.3 step 1, 3.7)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(
    `1:${randomBytes(32).toString('base64')}`,
    { min: 32, max: 32 },
    'SEALING_KEYS',
  );
  let app: postgres.Sql;
  let jobs: { name: string; payload: object }[] = [];
  let failFor: (attempt: number) => Error | null = () => null;
  let sends = 0;
  const queue: TransactionalQueue = {
    send: async (name, envelope) => {
      sends += 1;
      const failure = failFor(sends);
      if (failure) throw failure;
      jobs.push({ name, payload: envelope.payload });
      return randomUUID();
    },
  };
  const lines: string[] = [];
  const context = {
    requestId: 'schedule.reply-intake',
    log: createLogger({ level: 'info' }, { write: (line: string) => lines.push(line) }),
  } as unknown as JobContext;
  const deps = (source: InboundSource, more: Partial<ReplyIntakeDeps> = {}): ReplyIntakeDeps => ({
    sql: app,
    source,
    queue,
    sealing,
    ownDomains: ['mail.streamerpay.example', 'news.streamerpay.example'],
    clock: () => NOW,
    ...more,
  });
  const inboxOf = (messages: Parameters<typeof fixtureInbox>[0]) =>
    fixtureInbox(messages, { server: SERVER });

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    jobs = [];
    sends = 0;
    failFor = () => null;
    lines.length = 0;
  });

  const lead = async (email: string): Promise<string> => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES (${email}, ${email}, ${randomUUID()}, true, 'in_sequence') RETURNING id
    `;
    return row?.id ?? '';
  };
  /** The replies stored from these messages, opened. */
  const stored = async (ids: string[]) => {
    const rows = await db.sql<
      {
        id: string;
        provider_message_id: string;
        sender_check: string;
        lead_id: string | null;
        model: string | null;
        body_encrypted: Buffer;
        body_key_version: number;
      }[]
    >`
      SELECT * FROM inbound_replies
      WHERE provider_message_id IN ${db.sql(ids.map((id) => `fixture:${id}`))}
    `;
    const byId = new Map(rows.map((row) => [row.provider_message_id, row]));
    return ids.map((id) => {
      const row = byId.get(`fixture:${id}`);
      if (!row) throw new Error(`${id} is not stored`);
      return { ...row, words: openReplyWords(sealing, row) };
    });
  };

  it('stores plain, HTML, Gmail-quoted and Outlook-quoted replies, and queues each', async () => {
    const leads = {
      plain: await lead('maya@streams.example'),
      'html-only': await lead('kai@inbox.example'),
      'gmail-quoted': await lead('sam.plays@gmail.example'),
      'outlook-desktop': await lead('jo@studio.example'),
      'outlook-web': await lead('ines@canal.example'),
      'apple-inline': await lead('rio@night.example'),
    };
    const names = Object.keys(leads);
    const inbox = inboxOf(Object.fromEntries(names.map((name) => [name, fixture(name)])));
    expect(await takeReplies(deps(inbox), context)).toEqual({
      stored: 6,
      support: 0,
      repeated: 0,
      unreadable: 0,
    });
    expect(inbox.left).toEqual([]);

    const rows = await stored(names);
    expect(rows.map((row) => row.lead_id)).toEqual(Object.values(leads));
    expect(rows.map((row) => row.sender_check)).toEqual([
      'pass',
      'none',
      'pass',
      'pass',
      'fail',
      'none',
    ]);
    const words = Object.fromEntries(names.map((name, i) => [name, rows[i]?.words]));
    const quoted = { subject: 'RE: About the revenue from your streams', whole: false };
    expect(words).toMatchObject({
      plain: { text: expect.stringMatching(/^Hi Alex,[^]*Maya$/) as string },
      'gmail-quoted': {
        text: 'Yes please! My channel is https://twitch.tv/samplays\n\nIs the 30% before or after tax?',
      },
      'outlook-desktop': { ...quoted, attachments: 1 },
      'outlook-web': { ...quoted, text: '¿Cuánto se gana por copia?', attachments: 0 },
      'apple-inline': { text: 'When do they come out?\n\nDone!\n\nSent from my iPhone' },
    } satisfies Record<string, Partial<ReplyWords>>);
    // Our own email, quoted in each of them, is nowhere.
    expect(JSON.stringify(words)).not.toMatch(/Unsubscribe|filled in our form/);

    expect(jobs).toEqual(
      rows.map((row) => ({ name: REPLY_CLASSIFY_JOB, payload: { replyId: row.id } })),
    );
    // The logs say what happened, and nothing of who wrote or what.
    expect(lines).toHaveLength(6);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      msg: 'reply stored',
      replyId: rows[0]?.id,
      from: 'lead',
      next: 'classify',
    });
    expect(lines.join('')).not.toMatch(/@|revenue|Sounds fun|samplays/);
  });

  describe('someone who asks us to stop (plan 11.3 step 2, AT-43)', () => {
    /** Why an address gets nothing more, by what stops a lead's sequence and what holds mail. */
    const stopped = async (email: string) => {
      const [row] = await db.sql<{ status: string; stop: string | null; source: string | null }[]>`
        SELECT l.status, lead_sequence_stop(l.id) AS stop, s.source
        FROM leads l LEFT JOIN suppressions s USING (email_normalized)
        WHERE l.email_normalized = ${email}
      `;
      return row;
    };
    const forGood = { status: 'unsubscribed', stop: 'unsubscribed', source: 'reply_filter' };

    it('AT-43 suppresses an "unsubscribe" reply even when the Claude API is unavailable', async () => {
      const said = {
        bare: 'unsubscribe',
        // More than the request is there to read, so Claude would be asked about it.
        longer: 'Hi, please unsubscribe me from this. Who gave you my address, anyway?',
      };
      for (const [name, text] of Object.entries(said)) {
        jobs = [];
        lines.length = 0;
        const email = `maya43.${name}@streams.example`;
        await lead(email);
        const inbox = inboxOf({ [`at43-${name}`]: message(`Maya <${email}>`, text) });
        expect(await takeReplies(deps(inbox), context)).toMatchObject({ stored: 1 });
        // It is done as the reply is stored: its job has yet to run, and nothing else touched it.
        expect(jobs).toHaveLength(1);
        expect(await stopped(email)).toEqual(forGood);
        expect((await recipientState(app, email)).suppression).toBe('unsubscribe');
        expect(lines.map((line) => JSON.parse(line) as object)).toMatchObject([
          { msg: 'reply stored', stopped: true, from: 'lead' },
        ]);
        expect(lines.join('')).not.toMatch(/@|unsubscribe/);

        // Then the job runs, on every try of it, without ever getting an answer.
        const { fetch, requests } = claudeStub({ status: 503, type: 'api_error' });
        const raised: string[] = [];
        const classify = replyClassifyJob({
          sql: app,
          queue,
          sealing,
          alerter: {
            raise: async ({ key }) => {
              raised.push(key);
              return { opened: true, notified: true } as never;
            },
            clear: async () => false,
            open: async () => [],
          },
          clock: () => NOW,
          claude: claudeClient({
            apiKey: 'sk-ant-fixture-key',
            model: terms.ai_model,
            fetch,
            log: () => undefined,
          }),
        });
        const payload = jobs[0]?.payload as { replyId: string };
        const run = (retryCount: number) =>
          classify.handler(payload, {
            ...context,
            retryCount,
            signal: AbortSignal.timeout(60_000),
          });
        if (name === 'bare') {
          await run(0);
          expect(requests).toEqual([]);
        } else {
          for (let i = 0; i < REPLY_CLASSIFY_POLICY.retryLimit; i += 1) {
            await expect(run(i)).rejects.toThrow('The Claude API answered 503');
          }
          await run(REPLY_CLASSIFY_POLICY.retryLimit);
          expect(requests.length).toBeGreaterThan(REPLY_CLASSIFY_POLICY.retryLimit);
          expect(raised).toEqual(['claude_unavailable']);
        }
        expect(await stopped(email)).toEqual(forGood);
        expect(sendPolicy('lead', await recipientState(app, email)).send).toBe(false);
        // The rest of what they wrote is before a founder.
        const items = await db.sql`
          SELECT status FROM founder_queue_items
          WHERE subject = ${`inbound_reply:${payload.replyId}`}
        `;
        expect(items).toEqual(name === 'bare' ? [] : [{ status: 'open' }]);
      }
    });

    it('stops the address our email went to when they answer from another one', async () => {
      await lead('main@streams.example');
      const token = unsubscribeToken(sealing, 'main@streams.example');
      const { page } = unsubscribeLinks('https://streamerpay.example', token);
      const inbox = inboxOf({
        other: message(
          'manager@agency.example',
          `Please stop emailing us.\r\n\r\nOn Tue, 3 Nov 2026 at 10:00, Alex <alex@news.streamerpay.example> wrote:\r\n> Hi Maya,\r\n> Unsubscribe <${page}> from these emails.`,
        ),
      });
      await takeReplies(deps(inbox), context);
      expect(await stopped('main@streams.example')).toEqual(forGood);
      expect((await recipientState(app, 'manager@agency.example')).suppression).toBe('unsubscribe');
      const [reply] = await stored(['other']);
      expect(reply?.words.text).toBe('Please stop emailing us.');
    });

    it('takes no footer for a request: ours, quoted or not, or that of an automatic reply', async () => {
      const ours = readFileSync(
        new URL('../../../docs/emails/lead-e1.txt', import.meta.url),
        'utf8',
      );
      const senders = ['keen@streams.example', 'under@streams.example', 'holiday@streams.example'];
      for (const sender of senders) await lead(sender);
      const inbox = inboxOf({
        keen: message(
          senders[0] ?? '',
          `Count me in!\n\nOn Tue, Alex wrote:\n${ours.replace(/^/gm, '> ')}`,
        ),
        // A mail program that marks no quote: the whole message is read.
        under: message(senders[1] ?? '', `Count me in!\n\n${ours}`),
        holiday: {
          raw: `From: ${senders[2] ?? ''}\r\nAuto-Submitted: auto-replied\r\nSubject: Away\r\n\r\nI am away. Unsubscribe from our newsletter here: https://news.example/u`,
          receivedAt,
        },
      });
      expect(await takeReplies(deps(inbox), context)).toMatchObject({ stored: 3 });
      for (const sender of senders) {
        expect(await stopped(sender)).toEqual({ status: 'in_sequence', stop: null, source: null });
      }
    });
  });

  it('answers no program: bounces, out-of-office mail and our own mail come back', async () => {
    const inbox = inboxOf({
      bounce: fixture('bounce'),
      away: fixture('out-of-office'),
      own: message('StreamerPay <hello@news.streamerpay.example>', 'Hi'),
      person: message('new@stranger.example', 'Is this thing real?'),
    });
    expect(await takeReplies(deps(inbox), context)).toMatchObject({ stored: 4 });
    const rows = await stored(['bounce', 'away', 'own', 'person']);
    expect(rows.map((row) => row.model)).toEqual(['headers', 'headers', 'headers', null]);
    expect(lines.join('')).not.toContain('"stopped":true');
    expect(jobs).toEqual([{ name: REPLY_CLASSIFY_JOB, payload: { replyId: rows[3]?.id } }]);
  });

  it('puts away what it can never read, once, and takes in the rest', async () => {
    const inbox = inboxOf({
      nobody: { raw: 'Subject: No sender\r\n\r\nsecret words', receivedAt },
      deep: {
        raw: `From: deep@streams.example\r\n${Array.from(
          { length: 80 },
          (_, i) => `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n`,
        ).join('')}Content-Type: text/plain\r\n\r\nsecret words`,
        receivedAt,
      },
      after: message('after@streams.example', 'Hello'),
    });
    expect(await takeReplies(deps(inbox), context)).toEqual({
      stored: 1,
      support: 0,
      repeated: 0,
      unreadable: 2,
    });
    expect(inbox.left).toEqual([]);
    const warnings = lines.map((line) => JSON.parse(line) as object).slice(0, 2);
    expect(warnings).toMatchObject([
      { level: 40, message: 'nobody', reason: 'the message names no sender' },
      { level: 40, message: 'deep', reason: 'the message cannot be read: EMAXNESTINGDEPTH' },
    ]);
    expect(lines.join('')).not.toMatch(/secret|@/);
  });

  it('leaves what fails for the next run, and one failure holds up no other', async () => {
    const inbox = inboxOf({
      one: message('one@streams.example', 'One'),
      two: message('two@streams.example', 'Two'),
      three: message('three@streams.example', 'Three'),
    });
    failFor = (attempt) => (attempt === 2 ? new Error('the queue is down') : null);
    await expect(takeReplies(deps(inbox), context)).rejects.toThrow(
      'some replies could not be stored yet',
    );
    expect(inbox.left).toEqual(['two']);
    expect(await takeReplies(deps(inbox), context)).toMatchObject({ stored: 1 });
    expect(inbox.left).toEqual([]);
    expect(jobs).toHaveLength(3);
  });

  it('stores a message once when the source could not be told', async () => {
    const inbox = inboxOf({ again: message('again@streams.example', 'Once') });
    let down = true;
    const source: InboundSource = {
      ...inbox,
      name: inbox.name,
      done: async (id) => {
        if (down) throw new Error('the mailbox is away');
        await inbox.done(id);
      },
    };
    await expect(takeReplies(deps(source), context)).rejects.toThrow('some replies');
    down = false;
    expect(await takeReplies(deps(source), context)).toEqual({
      stored: 0,
      support: 0,
      repeated: 1,
      unreadable: 0,
    });
    expect(jobs).toHaveLength(1);
    expect(inbox.left).toEqual([]);
  });

  it('takes a batch at a time', async () => {
    const inbox = inboxOf(
      Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [
          `batch-${i}`,
          message(`batch-${i}@streams.example`, 'Hi'),
        ]),
      ),
    );
    expect(await takeReplies(deps(inbox, { batch: 3 }), context)).toMatchObject({ stored: 3 });
    expect(inbox.left).toEqual(['batch-3', 'batch-4']);
  });

  it('lets no address into an error, a log or the job’s record of it', async () => {
    const source: InboundSource = {
      name: 'fixture',
      waiting: async () => ['bad'],
      // Never what a reader gives: the database refuses an address that is not in lower case.
      read: async () => ({
        id: 'bad',
        receivedAt,
        from: 'Private@Streams.example',
        senderCheck: 'none',
        subject: '',
        headers: [],
        text: 'private',
        html: null,
        attachments: 0,
      }),
      done: async () => undefined,
    };
    const job = replyIntakeJob(deps(source));
    const error: unknown = await job.handler({} as never, context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    context.log.error({ err: error }, 'job failed');
    expect(lines.join('')).toContain('inbound_replies_sender_check');
    expect(lines.join('')).not.toMatch(/private/i);
    expect(JSON.stringify((error as AggregateError).errors)).not.toMatch(/private/i);
  });

  it('looks every minute, and says nothing when nothing came', async () => {
    const inbox = inboxOf({ job: message('job@streams.example', 'Hi') });
    const job = replyIntakeJob(deps(inbox));
    expect(job).toMatchObject({ name: 'reply-intake', cron: '* * * * *', retryLimit: 0 });
    await job.handler({} as never, context);
    expect(lines.map((line) => (JSON.parse(line) as { msg: string }).msg)).toEqual([
      'reply stored',
      'replies taken in',
    ]);
    lines.length = 0;
    await job.handler({} as never, context);
    expect(lines).toEqual([]);
  });
});
