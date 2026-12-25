import { randomUUID } from 'node:crypto';

import { REPLIES_READ_PER_SENDER, terms } from '@sp/config';
import {
  approveVariant,
  closeAccount,
  decideQueueItem,
  getVariant,
  issueConsoleInvite,
  migrate,
  openReplyChecks,
  recipientState,
  REPLY_CLASSIFY_POLICY,
  REPLY_DRAFT_JOB,
  REPLY_SIGN_IN_STEP,
  REPLY_SIGN_IN_TEMPLATE_ID,
  retireVariant,
  saveEmailPreferences,
  saveVariantDraft,
  storeReply,
  unsubscribeAddress,
  type Alert,
  type Alerter,
  type IncomingReply,
  type ReplyWords,
  type TransactionalQueue,
} from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { seedSale } from '@sp/db/money-fixtures';
import {
  createLogger,
  FOUNDER_REASONS,
  generateKeyEntry,
  newSupportReference,
  parseKeyring,
  readLeadToken,
  REPLY_CATEGORIES,
  sendPolicy,
  type FounderReason,
  type ReplyCategory,
} from '@sp/domain';
import { REPLY_SIGN_IN_DRAFT } from '@sp/emails';
import {
  claudeClient,
  createMailer,
  EmailTransportError,
  memoryTransport,
  type MemoryTransport,
} from '@sp/integrations';
import {
  CLAUDE_ANSWERS,
  claudeMessage,
  claudeStub,
  sorted,
  type SaidAboutReply,
  type StubAnswer,
} from '@sp/integrations/fixtures/claude';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CLAUDE_ALERT } from './claude-alert';
import type { JobContext } from './jobs';
import { sendQueuedMessage } from './messages';
import {
  actOnReply,
  classifyStoredReply,
  REPLY_WAITING_ALERT,
  replyActionsJob,
  replyClassifyJob,
  runReplyActions,
  type ReplyClassifyDeps,
} from './reply-classify';
import { MESSAGE_TEMPLATES } from './templates';

const ORIGIN = 'https://streamerpay.example';
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const senders = {
  transactional: 'StreamerPay <hello@mail.streamerpay.example>',
  lead: 'Alex at StreamerPay <alex@news.streamerpay.example>',
};
const HOUR = 3_600_000;
const NOW = new Date('2026-11-05T10:00:00Z');
const WROTE = new Date('2026-11-05T09:58:00Z');
/** Asks us to stop in words the keyword pre-filter does not know. */
const LEAVE_ME = 'I would rather you left me alone from here on.';

/**
 * What follows from a reply (plan 11.3 steps 3 to 5, P22, P23) on a real database as the app role:
 * the real Claude client against answers of the API's shapes, the real send job through the
 * in-memory transport. Every category, and every way an answer can fail to settle anything.
 */
describe('what follows from a reply (plan 11.3, P23)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  let app: postgres.Sql;
  let founderId = '';
  let transport: MemoryTransport;
  let now = NOW;
  /** The messages whose send job is queued. */
  let sends: string[] = [];
  /** The replies whose draft job is queued. */
  let drafts: string[] = [];
  let queueDown = false;
  let resendRefuses = false;
  let alerts: Alert[] = [];
  let cleared: string[] = [];
  const queue: TransactionalQueue = {
    send: async (name, envelope) => {
      if (queueDown) throw new Error('the queue is down');
      const { messageId, replyId } = envelope.payload as { messageId?: string; replyId?: string };
      if (messageId) sends.push(messageId);
      if (name === REPLY_DRAFT_JOB && replyId) drafts.push(replyId);
      return randomUUID();
    },
  };
  const alerter = {
    raise: async (alert: Alert) => {
      alerts.push(alert);
      return { opened: true, notified: true } as never;
    },
    clear: async (key: string) => {
      cleared.push(key);
      return false;
    },
    open: async () => [],
  } satisfies Alerter;

  /** The job's dependencies, with Claude answering `answer`, and what Claude was asked. */
  const withClaude = (answer: StubAnswer | (() => StubAnswer)) => {
    const { fetch, requests } = claudeStub(answer);
    const claude = claudeClient({
      apiKey: 'sk-ant-fixture-key',
      model: terms.ai_model,
      fetch,
      log: () => undefined,
    });
    return { deps: { ...deps(), claude }, requests };
  };
  const deps = (): ReplyClassifyDeps => ({
    sql: app,
    queue,
    sealing,
    alerter,
    clock: () => now,
    claude: null,
  });
  const says = (said: SaidAboutReply) => withClaude(claudeMessage(sorted(said))).deps;
  const first = { requestId: 'req-1', lastTry: false };
  const last = { requestId: 'req-1', lastTry: true };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await issueConsoleInvite(db.sql, {
      email: 'alex@example.test',
      now: NOW,
    }));
    const [draft] = await db.sql<{ id: string }[]>`
      SELECT id FROM message_variants WHERE step = ${REPLY_SIGN_IN_STEP}
    `;
    await approve(draft?.id ?? '');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    // No reply of an earlier test is left for the minute's job to count.
    await db.sql`UPDATE inbound_replies SET settled_at = now() WHERE settled_at IS NULL`;
    transport = memoryTransport();
    now = NOW;
    sends = [];
    drafts = [];
    queueDown = false;
    resendRefuses = false;
    alerts = [];
    cleared = [];
  });

  const approve = async (id: string) => {
    const read = await getVariant(db.sql, id);
    if (!read) throw new Error('no such draft');
    return approveVariant(db.sql, id, read, { founderId, signature: 'Alex', reason: 'Reads well' });
  };
  let leads = 0;
  const lead = async (status = 'in_sequence') => {
    leads += 1;
    const email = `streamer-${leads}@streams.example`;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES (${email}, ${email}, ${randomUUID()}, true, ${status}) RETURNING id
    `;
    return { id: row?.id ?? '', email };
  };
  const store = async (
    sender: string,
    words: Partial<ReplyWords> = {},
    reply: Partial<IncomingReply> = {},
  ): Promise<string> => {
    const result = await storeReply(
      app,
      { queue, sealing },
      {
        providerMessageId: `test:${randomUUID()}`,
        sender,
        senderCheck: 'pass',
        words: {
          subject: 'Re: About the revenue',
          text: 'A private sentence',
          whole: false,
          attachments: 0,
          quotedFor: [sender],
          ...words,
        },
        automatic: null,
        receivedAt: WROTE,
        ...reply,
      },
      { requestId: 'req-1', now },
    );
    if (result.status !== 'stored') throw new Error(result.status);
    return result.id;
  };
  /** Where a reply, its lead and the founders stand. */
  const standing = async (id: string) => {
    const [row] = await db.sql<
      {
        category: string | null;
        settled: boolean;
        lead: string | null;
        engaged: boolean;
        stopped: string | null;
        channel: string | null;
        founder: string | null;
        urgent: boolean | null;
      }[]
    >`
      SELECT r.classification->>'category' AS category, r.settled_at IS NOT NULL AS settled,
             l.status AS lead, s.source AS stopped, l.channel_url_hint AS channel,
             EXISTS (SELECT 1 FROM funnel_events f
                     WHERE f.subject_id = l.id AND f.event = 'lead.engaged') AS engaged,
             q.evidence->>'why' AS founder, q.urgent
      FROM inbound_replies r
      LEFT JOIN leads l ON l.id = r.lead_id
      LEFT JOIN suppressions s ON s.email_normalized = r.sender
      LEFT JOIN founder_queue_items q ON q.subject = 'inbound_reply:' || r.id::text
      WHERE r.id = ${id}
    `;
    if (!row) throw new Error('no reply');
    return row;
  };
  const untouched = {
    lead: 'in_sequence',
    engaged: false,
    stopped: null,
    channel: null,
    founder: null,
    urgent: null,
  };
  /** Runs the queued send jobs. */
  const sendAll = async () => {
    for (const id of sends.splice(0)) {
      await sendQueuedMessage(
        {
          sql: app,
          mailer: createMailer({
            transport: {
              send: (message) => {
                if (resendRefuses) throw new EmailTransportError('Resend refused it', false, 422);
                return transport.send(message);
              },
            },
            senders,
            company,
            recipient: (email) => recipientState(app, email),
          }),
          templates: MESSAGE_TEMPLATES,
          company,
          origin: ORIGIN,
          ourHosts: ['streamerpay.example'],
          sealing,
          alerter,
          clock: () => now,
        },
        id,
      );
    }
  };
  const sentTo = (email: string) => transport.sent.filter((message) => message.to === email);
  const act = () => runReplyActions(deps(), 'schedule.reply-actions');
  const outcomeOf = (id: string) => actOnReply(deps(), id, 'req-2');
  const itemOf = async (id: string) => {
    const [item] = await db.sql<{ id: string }[]>`
      SELECT id FROM founder_queue_items WHERE subject = ${`inbound_reply:${id}`}
    `;
    return item?.id ?? '';
  };
  const decide = async (id: string, category: ReplyCategory, decision = 'sort') =>
    decideQueueItem(app, await itemOf(id), {
      founderId,
      decision,
      ...(decision === 'sort' ? { choice: category } : {}),
      now,
    });

  describe('what it says of the email that it answers (11.6, T34)', () => {
    /** An E1 to them, two days before they wrote, and what is written down against it. */
    const emailed = async (to: { id: string; email: string }) => {
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, variant_id,
                              idempotency_key, sent_at)
        SELECT ${to.email}, ${to.id}, 'sequence', 1, 'lead.e1', id, ${`sequence:e1:${to.id}`},
               ${new Date(WROTE.getTime() - 48 * HOUR)}
        FROM message_variants WHERE step = 'e1' RETURNING id
      `;
      return async () =>
        (
          await db.sql<{ reaction: string; at: Date }[]>`
            SELECT reaction, at FROM message_reactions WHERE message_id = ${row?.id ?? ''}
            ORDER BY reaction
          `
        ).map(({ reaction, at }) => [reaction, at] as const);
    };

    it('is an answer as Claude sorts it, whatever a person wrote, from when they wrote it', async () => {
      const expected: Record<ReplyCategory, string[]> = {
        interested: ['replied'],
        question: ['replied'],
        sent_channel_link: ['replied'],
        not_a_streamer: ['replied'],
        // They left because of it, and that is what it counts for.
        unsubscribe: ['replied', 'unsubscribed'],
        hostile: ['replied'],
        other: ['replied'],
        auto_reply: [],
      };
      for (const category of REPLY_CATEGORIES) {
        const to = await lead();
        const reactions = await emailed(to);
        const id = await store(to.email, { text: LEAVE_ME, quotedFor: [] });
        expect(await reactions()).toEqual([]);
        now = new Date(NOW.getTime() + HOUR);
        await classifyStoredReply(says({ category }), id, first);
        expect({ category, seen: await reactions() }).toEqual({
          category,
          seen: expected[category].map((reaction) => [reaction, WROTE]),
        });
      }
    });

    it('is none while Claude is in doubt or the sender may be forged, until a founder says so', async () => {
      const cases: [SaidAboutReply, Partial<IncomingReply>][] = [
        [{ category: 'interested', confidence: 'low' }, {}],
        [{ category: 'interested' }, { senderCheck: 'fail' }],
      ];
      for (const [said, reply] of cases) {
        const to = await lead();
        const reactions = await emailed(to);
        const id = await store(to.email, {}, reply);
        expect(await classifyStoredReply(says(said), id, first)).toBe('founder');
        expect(await reactions()).toEqual([]);
        await decide(id, 'other', 'done');
        expect(await reactions()).toEqual([['replied', WROTE]]);
      }
    });

    it('is an answer of a streamer who has signed up since, by the lead they were', async () => {
      const to = await lead();
      const reactions = await emailed(to);
      const [creator] = await db.sql<{ id: string }[]>`
        WITH account AS (
          INSERT INTO users (email, email_normalized)
          VALUES ('another@address.example', 'another@address.example') RETURNING id
        )
        INSERT INTO creators (user_id, handle) SELECT id, 'since_then' FROM account RETURNING id
      `;
      await db.sql`
        UPDATE leads SET status = 'signed_up', creator_id = ${creator?.id ?? ''} WHERE id = ${to.id}
      `;
      const id = await store('another@address.example');
      const claude = says({ category: 'question', question_topics: ['payouts'] });
      expect(await classifyStoredReply(claude, id, first)).toBe('founder');
      expect(await reactions()).toEqual([['replied', WROTE]]);
    });
  });

  describe('each category (11.3 step 5)', () => {
    it('unsubscribe: stops our mail when the words alone did not say so', async () => {
      const { id: leadId, email } = await lead();
      const id = await store(email, { text: LEAVE_ME, quotedFor: [] });
      expect(await standing(id)).toMatchObject({ ...untouched, settled: false });
      expect(await classifyStoredReply(says({ category: 'unsubscribe' }), id, first)).toBe(
        'settled',
      );
      expect(await standing(id)).toMatchObject({
        category: 'unsubscribe',
        settled: true,
        lead: 'unsubscribed',
        engaged: true,
        stopped: 'reply_classifier',
        founder: null,
      });
      expect(sendPolicy('lead', await recipientState(app, email)).send).toBe(false);
      const [row] = await db.sql`SELECT lead_sequence_stop(${leadId}::uuid) AS stop`;
      expect(row).toEqual({ stop: 'unsubscribed' });
      expect(sends).toEqual([]);
    });

    it('auto_reply: changes nothing, and is no engagement', async () => {
      const { email } = await lead();
      const id = await store(email);
      expect(await classifyStoredReply(says({ category: 'auto_reply' }), id, first)).toBe(
        'settled',
      );
      expect(await standing(id)).toEqual({ ...untouched, category: 'auto_reply', settled: true });
      expect(sends).toEqual([]);
    });

    it('interested: answers with the sign-in button, once, and ends the sequence', async () => {
      const { id: leadId, email } = await lead();
      const id = await store(email);
      const claude = says({ category: 'interested' });
      expect(await classifyStoredReply(claude, id, first)).toBe('answering');
      expect(await standing(id)).toMatchObject({ settled: false, lead: 'engaged', engaged: true });
      await sendAll();
      expect(sentTo(email)).toHaveLength(1);
      const [sent] = sentTo(email);
      expect(sent).toMatchObject({ from: senders.lead, subject: REPLY_SIGN_IN_DRAFT.subject });
      expect(sent?.text).toContain('30% of each sale after sales tax and card fees');
      expect(sent?.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
      // One button, whose token names this lead and this email.
      const buttons = [
        ...(sent?.html ?? '').matchAll(/<a[^>]+href="([^"]+)"[^>]+class="sp-button"/g),
      ];
      expect(sent?.html.match(/<a[^>]+class="sp-button"/g)).toHaveLength(1);
      const href = /href="(https:\/\/streamerpay\.example\/join\?t=[^"]+)"/.exec(
        buttons[0]?.[0] ?? sent?.html ?? '',
      )?.[1];
      const [message] = await db.sql<{ id: string; kind: string; sequence_step: number | null }[]>`
        SELECT id, kind, sequence_step FROM messages WHERE lead_id = ${leadId}
      `;
      expect(message).toMatchObject({ kind: 'reply', sequence_step: null });
      const token = new URL(href ?? 'https://x.example').searchParams.get('t');
      expect(readLeadToken(sealing, token)).toEqual({ leadId, messageId: message?.id });

      expect(await act()).toEqual({ settled: 1 });
      expect(await standing(id)).toMatchObject({ settled: true, founder: null });
      expect(await act()).toEqual({});
      expect(sends).toEqual([]);
    });

    it('sent_channel_link: keeps the channel, and answers the same way', async () => {
      const { email } = await lead();
      const id = await store(email, { text: 'Here you go: twitch.tv/maya_plays' });
      const claude = says({
        category: 'sent_channel_link',
        channel_urls: ['twitch.tv/maya_plays', 'https://evil.example/x'],
      });
      expect(await classifyStoredReply(claude, id, first)).toBe('answering');
      expect(await standing(id)).toMatchObject({
        lead: 'engaged',
        channel: 'https://twitch.tv/maya_plays',
        founder: null,
      });
      await sendAll();
      expect(sentTo(email)).toHaveLength(1);
    });

    it('question: goes to a founder, and nothing is sent (P22)', async () => {
      const { email } = await lead();
      const id = await store(email, { text: 'Which games? I am youtube.com/@maya' });
      const claude = says({
        category: 'question',
        question_topics: ['games'],
        channel_urls: ['youtube.com/@maya'],
      });
      expect(await classifyStoredReply(claude, id, first)).toBe('founder');
      expect(await standing(id)).toEqual({
        category: 'question',
        settled: false,
        lead: 'engaged',
        engaged: true,
        stopped: null,
        channel: 'https://youtube.com/@maya',
        founder: 'They ask a question',
        urgent: false,
      });
      expect(sends).toEqual([]);
      // With a draft on its way to them, asked for once.
      expect(await outcomeOf(id)).toBe('done');
      expect(drafts).toEqual([id]);
    });

    it('question: asks for no draft about a dispute, the law or the press, nor for a stranger', async () => {
      for (const topic of ['money_dispute', 'legal', 'press']) {
        const id = await store((await lead()).email);
        const claude = says({ category: 'question', question_topics: ['earnings', topic] });
        expect(await classifyStoredReply(claude, id, first)).toBe('founder');
      }
      const stranger = await store('someone@stranger.example');
      const claude = says({ category: 'question', question_topics: ['earnings'] });
      expect(await classifyStoredReply(claude, stranger, first)).toBe('founder');
      expect(drafts).toEqual([]);
      expect(sends).toEqual([]);
    });

    it('not_a_streamer: closes the lead', async () => {
      const { email } = await lead();
      const id = await store(email);
      expect(await classifyStoredReply(says({ category: 'not_a_streamer' }), id, first)).toBe(
        'settled',
      );
      expect(await standing(id)).toMatchObject({
        settled: true,
        lead: 'not_a_streamer',
        engaged: true,
        founder: null,
      });
      expect(sends).toEqual([]);
    });

    it.each([
      ['hostile', 'They are angry with us'],
      ['other', 'It fits no category'],
    ] as const)('%s: goes to a founder', async (category, founder) => {
      const { email } = await lead();
      const id = await store(email);
      expect(await classifyStoredReply(says({ category }), id, first)).toBe('founder');
      expect(await standing(id)).toMatchObject({
        settled: false,
        lead: 'engaged',
        engaged: true,
        founder,
      });
      expect(sends).toEqual([]);
    });

    it.each([
      ['legal', 'It is about a legal matter', true],
      ['press', 'It is from the press', true],
      ['money_dispute', 'They dispute what we paid or charged them', false],
      ['privacy', 'They ask about their personal data', false],
    ] as const)(
      'about %s: goes to a founder, whatever else they want',
      async (topic, why, urgent) => {
        for (const category of ['interested', 'not_a_streamer', 'unsubscribe'] as const) {
          const { email } = await lead();
          const id = await store(email);
          const claude = says({ category, question_topics: ['joining', topic] });
          expect(await classifyStoredReply(claude, id, first)).toBe('founder');
          expect(await standing(id)).toMatchObject({
            founder: why,
            urgent,
            engaged: true,
            // Someone who wants no more mail gets none, also while a founder reads why.
            lead: category === 'unsubscribe' ? 'unsubscribed' : 'engaged',
            stopped: category === 'unsubscribe' ? 'reply_classifier' : null,
          });
        }
        expect(sends).toEqual([]);
      },
    );

    it('a bare "stop" needs no Claude: it is engagement, and nothing else is left', async () => {
      const { email } = await lead();
      const id = await store(email, { text: 'STOP' });
      const { deps: claude, requests } = withClaude({ status: 500, type: 'api_error' });
      expect(await classifyStoredReply(claude, id, first)).toBe('settled');
      expect(requests).toEqual([]);
      expect(await standing(id)).toMatchObject({
        category: 'unsubscribe',
        settled: true,
        lead: 'unsubscribed',
        engaged: true,
        stopped: 'reply_filter',
      });
    });
  });

  describe('an answer in doubt (P23)', () => {
    it.each(REPLY_CATEGORIES)(
      'low confidence in %s changes nothing but a stop',
      async (category) => {
        const { email } = await lead();
        const id = await store(email, { text: 'twitch.tv/maya' });
        const claude = says({ category, confidence: 'low', channel_urls: ['twitch.tv/maya'] });
        expect(await classifyStoredReply(claude, id, first)).toBe('founder');
        const stop = category === 'unsubscribe';
        expect(await standing(id)).toEqual({
          ...untouched,
          category,
          settled: false,
          founder: FOUNDER_REASONS.low_confidence,
          urgent: false,
          ...(stop ? { lead: 'unsubscribed', stopped: 'reply_classifier' } : {}),
        });
        expect(sends).toEqual([]);
      },
    );

    it.each(REPLY_CATEGORIES)('needs_human in %s sends and closes nothing', async (category) => {
      const { email } = await lead();
      const id = await store(email);
      const claude = says({ category, needs_human: true });
      expect(await classifyStoredReply(claude, id, first)).toBe('founder');
      const person = category !== 'auto_reply';
      expect(await standing(id)).toMatchObject({
        settled: false,
        engaged: person,
        lead: category === 'unsubscribe' ? 'unsubscribed' : person ? 'engaged' : 'in_sequence',
        founder: FOUNDER_REASONS.needs_human,
      });
      expect(sends).toEqual([]);
    });

    const UNANSWERED: [keyof typeof CLAUDE_ANSWERS, FounderReason][] = [
      ['refused', 'refused'],
      ['allRefused', 'refused'],
      ['refusedPartway', 'refused'],
      ['cutOff', 'cut_off'],
      ['cutOffWhole', 'cut_off'],
      ['noRoom', 'cut_off'],
      ['notEnforced', 'unreadable'],
      ['wrongForm', 'unreadable'],
      ['missingField', 'unreadable'],
      ['notJson', 'unreadable'],
      ['noText', 'unreadable'],
    ];
    it.each(UNANSWERED)(
      '%s: goes to a founder unsorted, and holds the sequence',
      async (name, why) => {
        const { email } = await lead();
        const id = await store(email);
        const { deps: claude, requests } = withClaude(CLAUDE_ANSWERS[name]);
        expect(await classifyStoredReply(claude, id, first)).toBe('founder');
        expect(await standing(id)).toEqual({
          ...untouched,
          category: null,
          settled: false,
          founder: FOUNDER_REASONS[why],
          urgent: false,
        });
        // It is not asked again, and nothing is left for the minute's job.
        expect(await classifyStoredReply(claude, id, first)).toBe('done');
        expect(requests).toHaveLength(1);
        expect(await act()).toEqual({});
      },
    );

    it('from an address that fails its check: a founder decides, and no lead changes', async () => {
      for (const category of ['interested', 'sent_channel_link', 'not_a_streamer'] as const) {
        const { email } = await lead();
        const id = await store(email, {}, { senderCheck: 'fail' });
        expect(await classifyStoredReply(says({ category }), id, first)).toBe('founder');
        expect(await standing(id)).toEqual({
          ...untouched,
          category,
          settled: false,
          founder: 'Their address could not be verified',
          urgent: false,
        });
      }
      expect(sends).toEqual([]);
    });
  });

  describe('while Claude cannot be asked', () => {
    it('tries again while the API is down, then gives the reply to the founders', async () => {
      const { email } = await lead();
      const id = await store(email, { text: LEAVE_ME });
      const { deps: claude } = withClaude({ status: 529, type: 'overloaded_error' });
      await expect(classifyStoredReply(claude, id, first)).rejects.toThrow(
        'The Claude API answered 529 (overloaded_error)',
      );
      // A service that is busy for a moment alerts no one.
      expect(alerts).toEqual([]);
      expect(await standing(id)).toMatchObject({ ...untouched, category: null, settled: false });

      expect(await classifyStoredReply(claude, id, last)).toBe('founder');
      expect(await standing(id)).toMatchObject({
        category: null,
        settled: false,
        founder: 'Claude could not be reached, so nobody has read it',
      });
      expect(alerts).toMatchObject([{ key: CLAUDE_ALERT }]);
      expect(JSON.stringify(alerts)).not.toMatch(/@|left me alone/);
      // The founder's word is as good as Claude's.
      await decide(id, 'unsubscribe');
      expect(await act()).toEqual({ settled: 1 });
      expect(await standing(id)).toMatchObject({
        lead: 'unsubscribed',
        stopped: `founder:${founderId}`,
        engaged: true,
        settled: true,
      });
    });

    it('says at once when the API refuses the key or the request, and when it answers again', async () => {
      const { email } = await lead();
      const id = await store(email);
      for (const [status, type] of [
        [401, 'authentication_error'],
        [400, 'invalid_request_error'],
        [404, 'not_found_error'],
      ] as const) {
        const { deps: claude } = withClaude({ status, type });
        await expect(classifyStoredReply(claude, id, first)).rejects.toThrow(type);
      }
      expect(alerts.map(({ key }) => key)).toEqual([CLAUDE_ALERT, CLAUDE_ALERT, CLAUDE_ALERT]);
      expect(cleared).toEqual([]);
      const { deps: claude } = withClaude({ status: 429, type: 'rate_limit_error' });
      await expect(classifyStoredReply(claude, id, first)).rejects.toThrow('rate_limit_error');
      expect(alerts).toHaveLength(3);

      expect(await classifyStoredReply(says({ category: 'interested' }), id, first)).toBe(
        'answering',
      );
      expect(cleared).toEqual([CLAUDE_ALERT]);
    });

    it('gives every reply to the founders without an API key', async () => {
      const { email } = await lead();
      const id = await store(email);
      expect(await classifyStoredReply(deps(), id, first)).toBe('founder');
      expect(await standing(id)).toMatchObject({
        category: null,
        founder: 'Claude is not set up, so nobody has read it',
      });
      expect(alerts).toEqual([]);
      // What the words alone settled needs no one.
      const bare = await store((await lead()).email, { text: 'unsubscribe' });
      expect(await classifyStoredReply(deps(), bare, first)).toBe('settled');
    });

    it('finds a reply whose job was lost', async () => {
      const { email } = await lead();
      const id = await store(email);
      // The job's own window is over: replies are timed by when they were stored.
      now = new Date(Date.now() + 5 * HOUR);
      expect((await act()).founder).toBeGreaterThanOrEqual(1);
      expect(await standing(id)).toMatchObject({
        founder: 'Sorting it failed on our side, so nobody has read it',
      });
      expect(await act()).toEqual({});
    });
  });

  describe('more than once, or at the same time', () => {
    it('does everything once when the job runs again, or twice at once', async () => {
      const { id: leadId, email } = await lead();
      const id = await store(email);
      const { deps: claude, requests } = withClaude(CLAUDE_ANSWERS.answered);
      await Promise.all([
        classifyStoredReply(claude, id, first),
        classifyStoredReply(claude, id, first),
        act(),
      ]);
      expect(await classifyStoredReply(claude, id, first)).toBe('answering');
      expect(requests.length).toBeLessThanOrEqual(2);
      await sendAll();
      expect(sentTo(email)).toHaveLength(1);
      await act();
      expect(await classifyStoredReply(claude, id, first)).toBe('done');
      const events = await db.sql`
        SELECT 1 FROM funnel_events WHERE subject_id = ${leadId} AND event = 'lead.engaged'
      `;
      expect(events).toHaveLength(1);
      expect(await classifyStoredReply(claude, randomUUID(), first)).toBe('missing');
      expect(await outcomeOf(randomUUID())).toBe('missing');
    });

    it('asks Claude once when acting on the answer fails', async () => {
      const { email } = await lead();
      const id = await store(email);
      const { deps: claude, requests } = withClaude(CLAUDE_ANSWERS.answered);
      queueDown = true;
      await expect(classifyStoredReply(claude, id, first)).rejects.toThrow('the queue is down');
      // Nothing was half done, and what Claude said is kept.
      expect(await standing(id)).toMatchObject({ ...untouched, category: 'interested' });
      queueDown = false;
      expect(await classifyStoredReply(claude, id, first)).toBe('answering');
      expect(requests).toHaveLength(1);
      await sendAll();
      expect(sentTo(email)).toHaveLength(1);
    });

    it('does the others when one fails, and says that it did', async () => {
      const failing = await store((await lead()).email);
      const fine = await store((await lead()).email);
      queueDown = true;
      const interested = says({ category: 'interested' });
      await expect(classifyStoredReply(interested, failing, first)).rejects.toThrow();
      await classifyStoredReply(says({ category: 'hostile' }), fine, first);
      await decide(fine, 'not_a_streamer');
      await expect(act()).rejects.toThrow('some replies are not settled yet');
      expect(await standing(fine)).toMatchObject({ settled: true, lead: 'not_a_streamer' });
      queueDown = false;
      expect(await act()).toEqual({ answering: 1 });
    });
  });

  describe('the sign-in email', () => {
    it('answers two replies with one email, and a founder the one that comes after it', async () => {
      const { email } = await lead();
      const interested = says({ category: 'interested' });
      const one = await store(email);
      const two = await store(email, {}, { receivedAt: new Date(WROTE.getTime() + 30_000) });
      expect(await classifyStoredReply(interested, one, first)).toBe('answering');
      expect(await classifyStoredReply(interested, two, first)).toBe('answering');
      await sendAll();
      expect(await act()).toEqual({ settled: 2 });
      expect(sentTo(email)).toHaveLength(1);

      const later = await store(email, {}, { receivedAt: new Date(NOW.getTime() + HOUR) });
      expect(await classifyStoredReply(interested, later, first)).toBe('founder');
      expect(await standing(later)).toMatchObject({
        founder: 'They want in, and have had the sign-in email before',
      });
      expect(sends).toEqual([]);
    });

    it('never goes to someone whose mail we stopped: a founder is told', async () => {
      const { email } = await lead();
      await unsubscribeAddress(app, email, { source: 'test', now });
      const id = await store(email);
      expect(await classifyStoredReply(says({ category: 'interested' }), id, first)).toBe(
        'founder',
      );
      expect(await standing(id)).toMatchObject({
        lead: 'unsubscribed',
        founder: 'They want in, but our emails to them have stopped',
      });
      expect(sends).toEqual([]);

      // Stopped between the answer and the email: the send job asks again.
      const other = await lead();
      const next = await store(other.email);
      await classifyStoredReply(says({ category: 'interested' }), next, first);
      await unsubscribeAddress(app, other.email, { source: 'test', now });
      await sendAll();
      expect(sentTo(other.email)).toEqual([]);
      expect(await act()).toEqual({ founder: 1 });
      expect(await standing(next)).toMatchObject({
        founder: 'They want in, but our emails to them have stopped',
      });
    });

    it('goes to a founder when it could not be sent, or its job was lost', async () => {
      const refused = await lead();
      const id = await store(refused.email);
      await classifyStoredReply(says({ category: 'interested' }), id, first);
      resendRefuses = true;
      await sendAll();
      expect(await act()).toEqual({ founder: 1 });
      const why = 'The sign-in email to them could not be sent';
      expect(await standing(id)).toMatchObject({ founder: why });

      const lost = await store((await lead()).email);
      await classifyStoredReply(says({ category: 'interested' }), lost, first);
      sends = [];
      now = new Date(Date.now() + 3 * HOUR);
      expect(await outcomeOf(lost)).toBe('answering');
      now = new Date(Date.now() + 5 * HOUR);
      expect(await outcomeOf(lost)).toBe('founder');
      expect(await standing(lost)).toMatchObject({ founder: why });
    });

    it('has nothing to add for a lead who found the way in alone', async () => {
      const { id: leadId, email } = await lead();
      const id = await store(email);
      const [creator] = await db.sql<{ id: string }[]>`
        WITH account AS (
          INSERT INTO users (email, email_normalized) VALUES ('found@way.example', 'found@way.example')
          RETURNING id
        )
        INSERT INTO creators (user_id, handle) SELECT id, 'found_the_way' FROM account RETURNING id
      `;
      await db.sql`
        UPDATE leads SET status = 'signed_up', creator_id = ${creator?.id ?? ''} WHERE id = ${leadId}
      `;
      expect(await classifyStoredReply(says({ category: 'interested' }), id, first)).toBe(
        'settled',
      );
      expect(await standing(id)).toMatchObject({ lead: 'signed_up', founder: null });
      expect(sends).toEqual([]);
    });

    it('waits for wording a founder approved, and says so', async () => {
      const [approved] = await db.sql<{ id: string }[]>`
        SELECT id FROM message_variants WHERE step = ${REPLY_SIGN_IN_STEP} AND status = 'approved'
      `;
      await retireVariant(db.sql, approved?.id ?? '', { founderId, reason: 'Too long' });
      const { email } = await lead();
      const id = await store(email);
      expect(await classifyStoredReply(says({ category: 'interested' }), id, first)).toBe(
        'waiting',
      );
      expect(await standing(id)).toMatchObject({ settled: false, engaged: true, founder: null });
      expect(await act()).toEqual({ waiting: 1 });
      expect(alerts).toMatchObject([{ key: REPLY_WAITING_ALERT, detail: { leads: 1 } }]);
      cleared = [];

      // One that quotes the form date fits no lead without one.
      const write = async (body: string) => {
        const { id: draft } = await saveVariantDraft(
          db.sql,
          { ...REPLY_SIGN_IN_DRAFT, body },
          { founderId, reason: 'Shorter' },
        );
        await approve(draft);
        return draft;
      };
      await write('You left us your address on {{form_date}}. Sign in below.');
      expect(await act()).toEqual({ waiting: 1 });
      const fits = await write(REPLY_SIGN_IN_DRAFT.body);
      expect(await act()).toEqual({ answering: 1 });
      expect(cleared).toEqual([REPLY_WAITING_ALERT]);
      await sendAll();
      expect(sentTo(email)).toHaveLength(1);
      const [message] = await db.sql`
        SELECT variant_id, template_id FROM messages WHERE recipient = ${email}
      `;
      expect(message).toEqual({ variant_id: fits, template_id: REPLY_SIGN_IN_TEMPLATE_ID });
      expect(await act()).toEqual({ settled: 1 });
    });
  });

  describe('from a lead who changes their mind while an answer waits', () => {
    const later = (hours: number) => new Date(WROTE.getTime() + hours * HOUR);
    /** They want in, or do not stream, and the wording of the sign-in email is not approved. */
    const wrote = async (email: string, category: ReplyCategory, hours: number) => {
      const id = await store(email, {}, { receivedAt: later(hours) });
      return classifyStoredReply(says({ category }), id, first);
    };
    const waitingFor = async (work: () => Promise<void>) => {
      const approved = await db.sql<{ id: string }[]>`
        SELECT id FROM message_variants WHERE step = ${REPLY_SIGN_IN_STEP} AND status = 'approved'
      `;
      for (const { id } of approved) {
        await retireVariant(db.sql, id, { founderId, reason: 'Too long' });
      }
      await work();
      const { id } = await saveVariantDraft(db.sql, REPLY_SIGN_IN_DRAFT, {
        ...{ founderId, reason: 'Again' },
      });
      await approve(id);
      const acted = await act();
      await sendAll();
      return acted;
    };

    it('sends no sign-in email to who said since that they do not stream (policy 6.5)', async () => {
      const { email } = await lead();
      const acted = await waitingFor(async () => {
        expect(await wrote(email, 'interested', 0)).toBe('waiting');
        expect(await wrote(email, 'not_a_streamer', 1)).toBe('settled');
      });
      expect(acted).toEqual({ settled: 1 });
      expect(sentTo(email)).toEqual([]);
    });

    it('sends it to who wants in after all', async () => {
      const { email } = await lead();
      const acted = await waitingFor(async () => {
        expect(await wrote(email, 'not_a_streamer', 0)).toBe('settled');
        expect(await wrote(email, 'interested', 1)).toBe('waiting');
      });
      expect(acted).toEqual({ answering: 1 });
      expect(sentTo(email)).toHaveLength(1);
    });
  });

  describe('from someone who is no lead', () => {
    it('never answers a streamer who has signed up: a founder does', async () => {
      const [creator] = await db.sql<{ id: string }[]>`
        WITH account AS (
          INSERT INTO users (email, email_normalized)
          VALUES ('signed@streams.example', 'signed@streams.example') RETURNING id
        )
        INSERT INTO creators (user_id, handle) SELECT id, 'signed_up' FROM account RETURNING id
      `;
      const id = await store('signed@streams.example');
      expect(await classifyStoredReply(says({ category: 'interested' }), id, first)).toBe(
        'founder',
      );
      expect(await standing(id)).toMatchObject({
        lead: null,
        founder: 'A streamer who has signed up wrote back',
      });
      const stop = await store('signed@streams.example');
      expect(await classifyStoredReply(says({ category: 'unsubscribe' }), stop, first)).toBe(
        'settled',
      );
      expect(await standing(stop)).toMatchObject({ stopped: 'reply_classifier' });
      const [row] = await db.sql`SELECT status FROM creators WHERE id = ${creator?.id ?? ''}`;
      expect(row).toEqual({ status: 'active' });
      expect(sends).toEqual([]);
    });

    it('brings all that somebody writes who closed their account, and is owed money, to a founder', async () => {
      const ago = (days: number) => new Date(NOW.getTime() - days * 24 * HOUR);
      const kim = await seedStreamer(db.sql, 'kim_left');
      const address = 'kim_left@streamer.test';
      await seedSale(db.sql, { code: kim.code, at: ago(40) });
      await closeAccount(app, { userId: kim.userId, scope: 'account', now: ago(10) });
      const why = 'They closed their account, and something is still on its way to them';
      // An answer to "Your payout came back": no question, and nothing in it quotes us.
      const subject = 'Re: Your October 2026 payout came back';
      const words = { subject, text: 'I have a new bank account now.', quotedFor: [] };

      const id = await store(address, words);
      const other = says({ category: 'other', question_topics: ['payouts'] });
      expect(await classifyStoredReply(other, id, first)).toBe('founder');
      expect(await standing(id)).toMatchObject({ settled: false, founder: why });
      // The founder can answer from the queue, at the address that we kept for this.
      await decideQueueItem(app, await itemOf(id), {
        ...{ founderId, decision: 'answer', now },
        letter: {
          ...{ subject, text: 'Here is what to do.', signature: 'Alex', accepted: [] },
          ...{ queue, sealing, requestId: 'req-3' },
        },
      });
      await sendAll();
      expect(sentTo(address)).toMatchObject([{ subject }]);

      for (const category of REPLY_CATEGORIES) {
        const next = await store(address, words);
        const outcome = await classifyStoredReply(says({ category }), next, first);
        expect({ category, outcome }).toEqual({ category, outcome: 'founder' });
        expect(await standing(next)).toMatchObject({ category, settled: false, founder: why });
      }
    });

    it('files nothing unread that names a conversation with support', async () => {
      // From another address than the one we answer to, so it cannot join that conversation.
      const subject = `Re: The game doesn’t work (#${newSupportReference()})`;
      const id = await store('second@address.example', { subject, quotedFor: [] });
      expect(await classifyStoredReply(says({ category: 'other' }), id, first)).toBe('founder');
      expect((await standing(id)).founder).toContain('names a conversation with support');
    });

    it('tells the founders of a stranger who wants something, and of no advertisement', async () => {
      const wrote = async (category: ReplyCategory, quotedFor: string[] = []) => {
        const id = await store(`${randomUUID()}@stranger.example`, { quotedFor });
        await classifyStoredReply(says({ category }), id, first);
        const { founder, settled } = await standing(id);
        return founder ?? (settled ? 'settled' : 'waits');
      };
      const { email } = await lead();
      expect(await wrote('interested')).toBe('Someone we do not know wrote to us');
      expect(await wrote('question')).toBe('They ask a question');
      expect(await wrote('hostile')).toBe('They are angry with us');
      expect(await wrote('unsubscribe')).toBe(
        'They want no more mail, and we do not know which address we write to',
      );
      expect(await wrote('other')).toBe('settled');
      // They answer an email we sent to a lead.
      expect(await wrote('other', [email])).toBe('It fits no category');
      expect(await wrote('unsubscribe', [email])).toBe('settled');
      expect((await recipientState(app, email)).suppression).toBe('unsubscribe');
      expect(sends).toEqual([]);
    });
  });

  describe('the category a founder gives it (11.3, 14.2)', () => {
    /** A reply Claude was unsure about, waiting for a founder. */
    const unsure = async (words: Partial<ReplyWords> = {}, said: SaidAboutReply = {}) => {
      const { id: leadId, email } = await lead();
      const id = await store(email, words);
      await classifyStoredReply(says({ category: 'other', confidence: 'low', ...said }), id, first);
      return { id, leadId, email };
    };

    it.each(REPLY_CATEGORIES)('%s: does what goes with it, once', async (category) => {
      const { id, email } = await unsure({ text: 'My channel: twitch.tv/maya' });
      await decide(id, category);
      const wantsIn = category === 'interested' || category === 'sent_channel_link';
      expect(await act()).toEqual(
        wantsIn
          ? { answering: 1 }
          : // Back to the founders, to answer it.
            category === 'question'
            ? { founder: 1 }
            : { settled: 1 },
      );
      await sendAll();
      await act();
      expect(sentTo(email)).toHaveLength(wantsIn ? 1 : 0);
      const { founder, urgent, ...after } = await standing(id);
      expect({ founder, urgent }).toEqual({
        founder: FOUNDER_REASONS.low_confidence,
        urgent: false,
      });
      expect(after).toEqual({
        // What Claude said stands beside it, for the test set.
        category: 'other',
        settled: true,
        engaged: category !== 'auto_reply',
        lead:
          category === 'unsubscribe'
            ? 'unsubscribed'
            : category === 'not_a_streamer'
              ? 'not_a_streamer'
              : category === 'auto_reply'
                ? 'in_sequence'
                : 'engaged',
        stopped: category === 'unsubscribe' ? `founder:${founderId}` : null,
        channel: category === 'sent_channel_link' ? 'https://twitch.tv/maya' : null,
      });
      expect(await act()).toEqual({});
    });

    it('brings a question back with a draft on its way, once, and sends nothing itself', async () => {
      const { id, email } = await unsure();
      await decide(id, 'question');
      expect(await act()).toEqual({ founder: 1 });
      expect(await act()).toEqual({});
      const items = await db.sql`
        SELECT status, evidence->>'why' AS why FROM founder_queue_items
        WHERE subject IN (${`inbound_reply:${id}`}, ${`inbound_question:${id}`}) ORDER BY id
      `;
      expect(items).toEqual([
        { status: 'resolved', why: FOUNDER_REASONS.low_confidence },
        { status: 'open', why: 'You filed it as a question, so it needs an answer' },
      ]);
      expect(drafts).toEqual([id]);
      expect(sends).toEqual([]);
      expect(sentTo(email)).toEqual([]);
    });

    it('brings a stranger’s question back to nobody: we may not answer it from here', async () => {
      const id = await store('unsure@stranger.example');
      await classifyStoredReply(says({ category: 'question', confidence: 'low' }), id, first);
      await decide(id, 'question');
      expect(await act()).toEqual({ settled: 1 });
      expect(drafts).toEqual([]);
    });

    it('asks no founder twice: what cannot be sent then is only not sent', async () => {
      const { id, email } = await unsure();
      await unsubscribeAddress(app, email, { source: 'test', now });
      await decide(id, 'interested');
      expect(await act()).toEqual({ settled: 1 });
      expect(sends).toEqual([]);
      const items = await db.sql`
        SELECT status FROM founder_queue_items WHERE subject = ${`inbound_reply:${id}`}
      `;
      expect(items).toEqual([{ status: 'resolved' }]);
    });

    it('stops no one a second time who has turned an email back on since', async () => {
      const { id, email } = await unsure({}, { category: 'unsubscribe' });
      expect((await recipientState(app, email)).suppression).toBe('unsubscribe');
      const choices = { lead_mail: false, nudges: false, recaps: true };
      await saveEmailPreferences(app, email, choices, now);
      await decide(id, 'unsubscribe');
      expect(await act()).toEqual({ settled: 1 });
      expect(sendPolicy('recap', await recipientState(app, email)).send).toBe(true);
    });

    it('works for a reply that was never sorted, and one past the day’s limit', async () => {
      const { email } = await lead();
      const id = await store(email, { text: 'youtube.com/@maya, count me in' });
      await classifyStoredReply(withClaude(CLAUDE_ANSWERS.refused).deps, id, first);
      await decide(id, 'sent_channel_link');
      expect(await act()).toEqual({ answering: 1 });
      expect(await standing(id)).toMatchObject({
        category: null,
        channel: 'https://youtube.com/@maya',
      });

      const often = await lead();
      for (let i = 0; i < REPLIES_READ_PER_SENDER; i += 1) await store(often.email);
      const over = await store(often.email);
      expect((await standing(over)).founder).toMatch(/^They wrote over/);
      await decide(over, 'question');
      expect((await act()).founder).toBe(1);
      expect(await standing(over)).toMatchObject({ lead: 'engaged', settled: true });
    });
  });

  describe('the category a founder corrects (P23)', () => {
    /** A reply that Claude was sure about and code dealt with, before a founder to check. */
    const dealtWith = async (said: SaidAboutReply, words: Partial<ReplyWords> = {}) => {
      await db.sql`UPDATE inbound_replies SET human_label = 'other' WHERE human_label IS NULL`;
      await db.sql`
        DELETE FROM founder_queue_items WHERE kind = 'reply_check' AND status = 'open'
      `;
      const { id: leadId, email } = await lead();
      const id = await store(email, words);
      await classifyStoredReply(says(said), id, first);
      await sendAll();
      await act();
      now = new Date(now.getTime() + 24 * HOUR);
      expect(await openReplyChecks(app, now)).toBe(1);
      return { id, leadId, email };
    };

    it('opens a lead again who streams after all, and does what they asked for', async () => {
      const { id, email } = await dealtWith({ category: 'not_a_streamer' });
      expect(await standing(id)).toMatchObject({ lead: 'not_a_streamer', settled: true });
      await decide(id, 'interested');
      expect(await act()).toEqual({ answering: 1 });
      await sendAll();
      expect(sentTo(email)).toHaveLength(1);
      expect(await act()).toEqual({ settled: 1 });
      expect(await standing(id)).toMatchObject({ lead: 'engaged', settled: true });
    });

    it('brings a question back that Claude took for an automatic reply', async () => {
      const { id } = await dealtWith({ category: 'auto_reply' });
      expect(await standing(id)).toMatchObject({ lead: 'in_sequence', engaged: false });
      await decide(id, 'question');
      expect(await act()).toEqual({ founder: 1 });
      expect(await standing(id)).toMatchObject({ lead: 'engaged', engaged: true });
      expect(drafts).toEqual([id]);
    });

    it('stops writing to someone whom Claude did not understand, in the founder’s name', async () => {
      const { id, email } = await dealtWith({ category: 'interested' }, { text: LEAVE_ME });
      expect(sentTo(email)).toHaveLength(1);
      await decide(id, 'unsubscribe');
      expect(await act()).toEqual({ settled: 1 });
      expect(await standing(id)).toMatchObject({
        lead: 'unsubscribed',
        stopped: `founder:${founderId}`,
      });
    });

    it('never lifts a stop, even one that was a mistake', async () => {
      const { id, email } = await dealtWith({ category: 'unsubscribe' });
      await decide(id, 'interested');
      expect(await act()).toEqual({ settled: 1 });
      expect(sends).toEqual([]);
      expect((await recipientState(app, email)).suppression).toBe('unsubscribe');
      expect(await standing(id)).toMatchObject({
        lead: 'unsubscribed',
        stopped: 'reply_classifier',
      });
    });

    it('does nothing again when a founder says that Claude was right', async () => {
      const { id, email } = await dealtWith({ category: 'interested' });
      const before = await standing(id);
      await decide(id, 'interested', 'confirm');
      expect(await act()).toEqual({});
      expect(sentTo(email)).toHaveLength(1);
      expect(await standing(id)).toEqual(before);
    });
  });

  describe('what others get to see', () => {
    it('tells Claude the reply, the subject and the lead’s stage, and nothing else', async () => {
      const { email } = await lead('engaged');
      const id = await store(email, { subject: 'Re: Hi', text: 'When do the games come out?' });
      const { deps: claude, requests } = withClaude(CLAUDE_ANSWERS.needsHuman);
      await classifyStoredReply(claude, id, first);
      expect(requests).toHaveLength(1);
      const { messages, model } = requests[0]?.body as {
        model: string;
        messages: { role: string; content: string }[];
      };
      expect(model).toBe(terms.ai_model);
      expect(JSON.parse(messages[0]?.content ?? '')).toEqual({
        stage: 'engaged',
        subject: 'Re: Hi',
        reply: 'When do the games come out?',
      });
      expect(JSON.stringify(requests[0]?.body)).not.toContain(email);
      expect(JSON.stringify(requests[0]?.body)).not.toContain(id);
    });

    it('logs IDs and outcomes, and keeps the row of a refused write out of the error', async () => {
      const lines: string[] = [];
      const log = createLogger({ level: 'info' }, { write: (line: string) => lines.push(line) });
      const context = {
        requestId: 'req-9',
        jobId: 'job-9',
        retryCount: 0,
        log,
        signal: AbortSignal.timeout(60_000),
      } as unknown as JobContext;
      const { email } = await lead();
      const id = await store(email, { text: 'A private sentence about twitch.tv/maya' });
      const claude = says({ category: 'sent_channel_link', channel_urls: ['twitch.tv/maya'] });
      const job = replyClassifyJob(claude);
      expect(job).toMatchObject({ name: 'reply-classify', ...REPLY_CLASSIFY_POLICY });
      await job.handler({ replyId: id } as never, context);
      await job.handler({ replyId: randomUUID() } as never, context);
      const minute = replyActionsJob(deps());
      expect(minute).toMatchObject({ name: 'reply-actions', cron: '* * * * *', retryLimit: 0 });
      await minute.handler({} as never, context);
      expect(lines.map((line) => JSON.parse(line) as object)).toMatchObject([
        { msg: 'reply sorted', replyId: id, outcome: 'answering' },
        { msg: 'no such reply', level: 40 },
        { msg: 'replies acted on', answering: 1 },
      ]);

      // The database refuses a change to the lead, and quotes the lead in its error.
      const next = await store((await lead()).email);
      await db.sql.unsafe(`
        ALTER TABLE leads ADD CONSTRAINT test_no_change CHECK (status <> 'not_a_streamer') NOT VALID
      `);
      const refused = replyClassifyJob(says({ category: 'not_a_streamer' }));
      const error: unknown = await refused
        .handler({ replyId: next } as never, context)
        .catch((e: unknown) => e);
      await db.sql`ALTER TABLE leads DROP CONSTRAINT test_no_change`;
      expect(error).toBeInstanceOf(Error);
      log.error({ err: error }, 'job failed');
      expect(lines.at(-1)).toContain('test_no_change');
      expect(lines.join('')).not.toMatch(/streams\.example|private|twitch/);
      expect(await outcomeOf(next)).toBe('settled');
    });

    it('gives a reply up on its last try, as pg-boss counts them', async () => {
      const { email } = await lead();
      const id = await store(email);
      const down = replyClassifyJob(withClaude('no connection').deps);
      const context = (retryCount: number) =>
        ({
          requestId: 'req-9',
          retryCount,
          log: { info: () => undefined, warn: () => undefined },
          signal: AbortSignal.timeout(60_000),
        }) as unknown as JobContext;
      const { retryLimit } = REPLY_CLASSIFY_POLICY;
      await expect(down.handler({ replyId: id } as never, context(retryLimit - 1))).rejects.toThrow(
        'The Claude API gave no answer (no connection)',
      );
      expect((await standing(id)).founder).toBeNull();
      await down.handler({ replyId: id } as never, context(retryLimit));
      expect((await standing(id)).founder).toBe(
        'Claude could not be reached, so nobody has read it',
      );
    });
  });
});
