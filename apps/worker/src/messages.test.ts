import { Writable } from 'node:stream';

import {
  createAlerter,
  migrate,
  MESSAGE_SEND_JOB,
  MESSAGE_SEND_POLICY,
  MessageBusyError,
  MessageKeyConflictError,
  queueMessage,
  recipientState,
  unsubscribeAddress,
  type Alert,
  type Alerter,
  type QueueMessageInput,
  type TransactionalQueue,
} from '@sp/db';
import { createLogger, generateKeyEntry, parseKeyring } from '@sp/domain';
import { BaseLayout, renderEmail } from '@sp/emails';
import {
  createMailer,
  EmailTransportError,
  memoryTransport,
  type EmailTransport,
  type Mailer,
  type MemoryTransport,
} from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { registerJobs, transactionalQueue } from './jobs';
import {
  giveUpMessage,
  messageSendJob,
  RenderRefused,
  SEND_PACE,
  sendQueuedMessage,
  type MessageTemplate,
  type MessageTemplates,
  type SendDeps,
} from './messages';
import { createBoss } from './queue';

const ORIGIN = 'https://streamerpay.example';
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const senders = {
  transactional: 'StreamerPay <hello@mail.streamerpay.example>',
  lead: 'StreamerPay <hello@news.streamerpay.example>',
};
const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

/** A template that renders the base layout; `withFooterLink: false` leaves the link out. */
const template = (
  kind: MessageTemplate['kind'],
  options: { withFooterLink?: boolean } = {},
): MessageTemplate => ({
  kind,
  render: async (message, context) => {
    const subject = `A ${kind} for you`;
    return {
      subject,
      ...(await renderEmail(
        createElement(BaseLayout, {
          company: context.company,
          unsubscribeUrl: options.withFooterLink === false ? null : context.unsubscribeUrl,
          subject,
          preheader: subject,
          children: `Message ${message.idempotencyKey}.`,
        }),
      )),
    };
  },
});

const TEMPLATES: MessageTemplates = {
  'test.lead': template('lead'),
  'test.payout': template('payout_notice'),
  'test.confirm': template('confirm'),
  'test.launch': template('launch'),
  'test.no_footer': template('launch', { withFooterLink: false }),
  // Says it renders a recap; queued as a payout notice below.
  'test.recap': template('recap'),
  // Refuses the messages whose key ends in ':bad' and renders the rest.
  'test.picky': {
    kind: 'payout_notice',
    render: async (message, context) => {
      if (message.idempotencyKey.endsWith(':bad')) throw new RenderRefused('a bad message');
      return template('payout_notice').render(message, context);
    },
  },
};

/** Fails `failures` times as `kind` says, then passes to `inner`. */
function flaky(
  inner: MemoryTransport,
  failures: number,
  kind: 'before' | 'after_accept',
): EmailTransport {
  let left = failures;
  return {
    async send(message) {
      if (left > 0) {
        left -= 1;
        if (kind === 'after_accept') await inner.send(message);
        throw new EmailTransportError('Resend could not be reached', true);
      }
      return inner.send(message);
    },
  };
}

/**
 * The send pipeline (plan 4.1 messages, 3.7) on a real database as the app role: queueing,
 * sending through the mailer with the in-memory transport, retries and the at-most-once rule.
 */
describe('message send pipeline (plan 4.1, 3.7)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let creatorId = '';
  let leadId = '';
  let variantId = '';
  const LEAD_EMAIL = 'maya.streams@gmail.com';
  const CREATOR_EMAIL = 'kai@example.test';
  let transport: MemoryTransport;
  let alerts: Alert[];
  const jobs: { name: string; payload: object }[] = [];
  const fakeQueue: TransactionalQueue = {
    send: async (name, envelope) => {
      jobs.push({ name, payload: envelope.payload });
      return `job_${jobs.length}`;
    },
  };
  const alerter = {
    raise: async (alert: Alert) => {
      alerts.push(alert);
      return { opened: true, notified: true } as never;
    },
    clear: async () => false,
    open: async () => [],
  } satisfies Alerter;

  const mailerOver = (inner: EmailTransport) =>
    createMailer({ transport: inner, senders, company, recipient: (e) => recipientState(app, e) });
  const deps = (over: Partial<SendDeps> = {}): SendDeps => ({
    sql: app,
    mailer: mailerOver(transport),
    templates: TEMPLATES,
    company,
    origin: ORIGIN,
    ourHosts: ['streamerpay.example'],
    sealing,
    alerter,
    ...over,
  });

  const queue = (input: Omit<QueueMessageInput, 'requestId'>, q = fakeQueue) =>
    app.begin((tx) => queueMessage(tx, q, { requestId: 'req_test_queue', ...input }));
  const row = async (id: string) =>
    (
      await db.sql<
        {
          kind: string;
          sequence_step: number | null;
          template_id: string;
          variant_id: string | null;
          idempotency_key: string;
          sent_at: Date | null;
          provider_id: string | null;
          cancelled_at: Date | null;
          cancel_reason: string | null;
        }[]
      >`SELECT * FROM messages WHERE id = ${id}`
    )[0];
  const payout = (key: string) =>
    queue({
      kind: 'payout_notice',
      recipient: CREATOR_EMAIL,
      creatorId,
      templateId: 'test.payout',
      idempotencyKey: `payout:${key}`,
    });

  /** Puts an address on a game's notify-me list, as a confirmed sign-up. */
  let signups = 0;
  const onList = async (email: string, gameSlug: string): Promise<string> => {
    const [signup] = await db.sql<{ id: string }[]>`
      INSERT INTO notify_signups (game_id, email, email_normalized, confirm_token_hash,
                                  consent_version, confirmed_at)
      SELECT id, ${email}, ${email}, ${(signups += 1).toString().padStart(64, '0')}, 1, now()
      FROM games WHERE slug = ${gameSlug}
      RETURNING id
    `;
    return signup?.id ?? '';
  };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${CREATOR_EMAIL}, ${CREATOR_EMAIL})
      RETURNING id
    `;
    const [creator] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, 'kai') RETURNING id
    `;
    creatorId = creator?.id ?? '';
    const [lead] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
      VALUES (${LEAD_EMAIL}, 'mayastreams@gmail.com', '01900000-0000-7000-8000-0000000000b1', true)
      RETURNING id
    `;
    leadId = lead?.id ?? '';
    const [variant] = await db.sql<{ id: string }[]>`
      INSERT INTO message_variants (step, slot, subject_template, body_template)
      VALUES ('e1', 1, 'A subject', 'A body') RETURNING id
    `;
    variantId = variant?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);

  beforeEach(() => {
    transport = memoryTransport();
    alerts = [];
    jobs.length = 0;
  });

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('queues a row with its kind, step, template, variant and key, and one job, once', async () => {
    const input = {
      kind: 'lead' as const,
      recipient: 'Maya.Streams@gmail.com',
      leadId,
      sequenceStep: 1 as const,
      templateId: 'test.lead',
      variantId,
      idempotencyKey: `sequence:e1:${leadId}`,
    };
    const first = await queue(input);
    expect(first.queued).toBe(true);
    expect(await row(first.id)).toMatchObject({
      kind: 'sequence',
      sequence_step: 1,
      template_id: 'test.lead',
      variant_id: variantId,
      idempotency_key: `sequence:e1:${leadId}`,
      sent_at: null,
    });
    expect(jobs).toEqual([{ name: MESSAGE_SEND_JOB, payload: { messageId: first.id } }]);

    // The same key again: the same message, no second job.
    expect(await queue(input)).toEqual({ id: first.id, queued: false });
    expect(jobs).toHaveLength(1);
    // The same key for something else is refused.
    await expect(queue({ ...input, templateId: 'test.payout' })).rejects.toBeInstanceOf(
      MessageKeyConflictError,
    );
    // A fourth sequence email, or E1 twice, is the database's to refuse (T31).
    await expect(
      queue({ ...input, idempotencyKey: `sequence:e1b:${leadId}` }),
    ).rejects.toMatchObject({
      code: '23505',
    });
  });

  it('sends lead mail from the lead stream with the unsubscribe headers, and stores the provider ID', async () => {
    const { id } = await queue({
      kind: 'lead',
      recipient: LEAD_EMAIL,
      leadId,
      sequenceStep: 2,
      templateId: 'test.lead',
      idempotencyKey: `sequence:e2:${leadId}`,
    });
    const outcome = await sendQueuedMessage(deps(), id);
    expect(outcome).toEqual({ status: 'sent', providerId: expect.stringMatching(/^mem_/) });
    const [sent] = transport.sent;
    expect(sent?.from).toBe(senders.lead);
    expect(sent?.to).toBe(LEAD_EMAIL);
    expect(sent?.idempotencyKey).toBe(`sequence:e2:${leadId}`);
    expect(sent?.headers['List-Unsubscribe']).toMatch(
      /^<https:\/\/streamerpay\.example\/unsubscribe\/one-click\?t=\d+\.[A-Za-z0-9_-]+>$/,
    );
    expect(sent?.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(sent?.text).toContain('https://streamerpay.example/unsubscribe?t=');
    expect(await row(id)).toMatchObject({
      provider_id: outcome.status === 'sent' ? outcome.providerId : 'none',
      cancelled_at: null,
    });
    expect((await row(id))?.sent_at).toBeInstanceOf(Date);
  });

  it('sends a payout notice from the transactional stream, with no unsubscribe header', async () => {
    const { id } = await payout('stream');
    expect((await sendQueuedMessage(deps(), id)).status).toBe('sent');
    expect(transport.sent[0]?.from).toBe(senders.transactional);
    expect(transport.sent[0]?.headers).toEqual({});
  });

  it('never sends one key twice: a second run, or two jobs at once', async () => {
    const { id } = await payout('twice');
    expect((await sendQueuedMessage(deps(), id)).status).toBe('sent');
    expect(await sendQueuedMessage(deps(), id)).toEqual({ status: 'already_done' });
    expect(transport.sent).toHaveLength(1);

    const { id: raced } = await payout('raced');
    const results = await Promise.allSettled([
      sendQueuedMessage(deps(), raced),
      sendQueuedMessage(deps(), raced),
    ]);
    expect(transport.sent).toHaveLength(2);
    const outcomes = results.map((r) =>
      r.status === 'fulfilled' ? r.value.status : (r.reason as Error).name,
    );
    expect(outcomes.filter((o) => o === 'sent')).toHaveLength(1);
    // The other found it locked (retried later) or already sent.
    for (const other of outcomes.filter((o) => o !== 'sent')) {
      expect([MessageBusyError.name, 'already_done']).toContain(other);
    }
  });

  it('retries a transient failure: nothing is recorded until it goes, and it goes once', async () => {
    const { id } = await payout('transient');
    const mailer = mailerOver(flaky(transport, 2, 'before'));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(sendQueuedMessage(deps({ mailer }), id)).rejects.toBeInstanceOf(
        EmailTransportError,
      );
      expect(await row(id)).toMatchObject({ sent_at: null, cancelled_at: null });
    }
    expect((await sendQueuedMessage(deps({ mailer }), id)).status).toBe('sent');
    expect(transport.sent).toHaveLength(1);
  });

  it('records the first answer after a lost one: the retry gets the same provider ID, not a second email', async () => {
    const { id } = await payout('lost-answer');
    const mailer = mailerOver(flaky(transport, 1, 'after_accept'));
    await expect(sendQueuedMessage(deps({ mailer }), id)).rejects.toBeInstanceOf(
      EmailTransportError,
    );
    const outcome = await sendQueuedMessage(deps({ mailer }), id);
    expect(outcome).toEqual({ status: 'sent', providerId: expect.stringMatching(/^mem_/) });
    expect(transport.sent).toHaveLength(1);
    expect((await row(id))?.provider_id).toBe(outcome.status === 'sent' ? outcome.providerId : '');
  });

  it('counts a key Resend says was used for other content as sent, since that attempt was accepted', async () => {
    const { id } = await payout('key-used');
    await transport.send({
      from: senders.transactional,
      to: CREATOR_EMAIL,
      subject: 'An earlier rendering',
      html: '<p>Earlier</p>',
      text: 'Earlier',
      headers: {},
      idempotencyKey: 'payout:key-used',
      tags: [],
    });
    expect(await sendQueuedMessage(deps(), id)).toEqual({ status: 'sent', providerId: null });
    expect(transport.sent).toHaveLength(1);
    expect(await row(id)).toMatchObject({ provider_id: null, cancelled_at: null });
  });

  it('cancels what the send policy stops, and sends nothing', async () => {
    await unsubscribeAddress(app, LEAD_EMAIL, { source: 'test', now: new Date() });
    const { id } = await queue({
      kind: 'lead',
      recipient: LEAD_EMAIL,
      leadId,
      sequenceStep: 3,
      templateId: 'test.lead',
      idempotencyKey: `sequence:e3:${leadId}`,
    });
    expect(await sendQueuedMessage(deps(), id)).toEqual({
      status: 'cancelled',
      reason: 'unsubscribed',
    });
    expect(transport.sent).toHaveLength(0);
    expect(await row(id)).toMatchObject({ sent_at: null, cancel_reason: 'unsubscribed' });
    // Done: a later run leaves it alone.
    expect(await sendQueuedMessage(deps(), id)).toEqual({ status: 'already_done' });
  });

  it('starts nothing with somebody who closed their account, and still tells them of a payout', async () => {
    const mail = (kind: 'recap' | 'payout_notice', templateId: string) =>
      queue({
        ...{ kind, templateId, recipient: CREATOR_EMAIL, creatorId },
        idempotencyKey: `closed:${kind}`,
      });
    const recap = await mail('recap', 'test.recap');
    const payout = await mail('payout_notice', 'test.payout');
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${creatorId}`;
    try {
      expect(await sendQueuedMessage(deps(), recap.id)).toEqual({
        status: 'cancelled',
        reason: 'paused',
      });
      expect((await sendQueuedMessage(deps(), payout.id)).status).toBe('sent');
      expect(transport.sent).toHaveLength(1);
    } finally {
      await db.sql`UPDATE creators SET status = 'active' WHERE id = ${creatorId}`;
    }
  });

  it('sends the launch email by the list as it stands when its turn comes', async () => {
    const email = 'viewer.list@example.test';
    const leave = () =>
      unsubscribeAddress(app, email, { source: 'unsubscribe_link', now: new Date() });
    const launch = async (signupId: string) =>
      (
        await queue({
          kind: 'launch',
          recipient: email,
          notifySignupId: signupId,
          templateId: 'test.launch',
          idempotencyKey: `launch:${signupId}`,
        })
      ).id;
    // They unsubscribed from everything once, and have signed up for a launch since.
    await leave();
    const first = await launch(await onList(email, 'horror'));
    expect((await sendQueuedMessage(deps(), first)).status).toBe('sent');
    expect(transport.sent[0]?.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

    // Off the list between the queue and the send: a sign-up for another game brings back that
    // game's email, not this one.
    const second = await launch(await onList(email, 'cozy'));
    await leave();
    const third = await launch(await onList(email, 'szr'));
    expect(await sendQueuedMessage(deps(), second)).toEqual({
      status: 'cancelled',
      reason: 'unsubscribed',
    });
    expect((await sendQueuedMessage(deps(), third)).status).toBe('sent');
    expect(transport.sent).toHaveLength(2);
  });

  it('refuses what can never go, cancels it and alerts once per template', async () => {
    const unknown = await queue({
      kind: 'payout_notice',
      recipient: CREATOR_EMAIL,
      creatorId,
      templateId: 'test.gone',
      idempotencyKey: 'payout:no-template',
    });
    const mismatch = await queue({
      kind: 'payout_notice',
      recipient: CREATOR_EMAIL,
      creatorId,
      templateId: 'test.recap',
      idempotencyKey: 'payout:wrong-kind',
    });
    const noFooter = await queue({
      kind: 'launch',
      recipient: 'viewer@example.test',
      notifySignupId: await onList('viewer@example.test', 'horror'),
      templateId: 'test.no_footer',
      idempotencyKey: 'launch:no-footer',
    });
    expect(await sendQueuedMessage(deps(), unknown.id)).toMatchObject({ status: 'refused' });
    expect(await sendQueuedMessage(deps(), mismatch.id)).toMatchObject({
      status: 'refused',
      detail: 'template test.recap sends recap, not service',
    });
    expect(await sendQueuedMessage(deps(), noFooter.id)).toMatchObject({
      status: 'refused',
      detail: 'the HTML part lacks the unsubscribe link',
    });
    expect(transport.sent).toHaveLength(0);
    for (const { id } of [unknown, mismatch, noFooter]) {
      expect(await row(id)).toMatchObject({ sent_at: null, cancel_reason: 'refused' });
    }
    expect(alerts.map((a) => a.key)).toEqual([
      'message_refused:test.gone',
      'message_refused:test.recap',
      'message_refused:test.no_footer',
    ]);
    // No address in an alert.
    expect(JSON.stringify(alerts)).not.toContain('@');
  });

  it('never refuses silently: the refusal is kept, and the job retries until the alert is raised', async () => {
    const { id } = await queue({
      kind: 'payout_notice',
      recipient: CREATOR_EMAIL,
      creatorId,
      templateId: 'test.gone',
      idempotencyKey: 'payout:alert-down',
    });
    const down = {
      ...alerter,
      raise: async () => {
        throw new Error('the alert store is down');
      },
    } satisfies Alerter;
    await expect(sendQueuedMessage(deps({ alerter: down }), id)).rejects.toThrow(
      'the alert store is down',
    );
    // The outcome is recorded even though the founders could not be told (their alert email may
    // go through the very Resend that is failing); the retry raises the alert.
    expect(await row(id)).toMatchObject({ sent_at: null, cancel_reason: 'refused' });
    expect(await sendQueuedMessage(deps(), id, 1)).toEqual({ status: 'already_done' });
    expect(alerts.map((a) => a.key)).toEqual(['message_refused:test.gone']);
    expect(await row(id)).toMatchObject({ cancel_reason: 'refused' });
  });

  it('records a refusal as possibly received only after a try that may have reached Resend', async () => {
    const refusing = mailerOver({
      send: async () => {
        throw new EmailTransportError('Resend refused the message (401)', false, 401);
      },
    });
    const answer = (error: EmailTransportError) =>
      mailerOver({
        send: async () => {
          throw error;
        },
      });
    // An earlier try Resend may have taken (unreachable): the refusal may follow a received email.
    const unreachable = await payout('refused-after-unreachable');
    await expect(
      sendQueuedMessage(
        deps({ mailer: answer(new EmailTransportError('Resend could not be reached', true)) }),
        unreachable.id,
      ),
    ).rejects.toBeInstanceOf(EmailTransportError);
    expect(await sendQueuedMessage(deps({ mailer: refusing }), unreachable.id, 1)).toMatchObject({
      status: 'refused',
    });
    expect(await row(unreachable.id)).toMatchObject({ cancel_reason: 'refused_maybe_sent' });
    // An earlier try only rate limited (429) was never taken: a plain refusal.
    const limited = await payout('refused-after-429');
    await expect(
      sendQueuedMessage(
        deps({
          mailer: answer(new EmailTransportError('Resend rate limited it (429)', true, 429)),
        }),
        limited.id,
      ),
    ).rejects.toBeInstanceOf(EmailTransportError);
    expect(await sendQueuedMessage(deps({ mailer: refusing }), limited.id, 1)).toMatchObject({
      status: 'refused',
    });
    expect(await row(limited.id)).toMatchObject({ cancel_reason: 'refused' });
    // A message's tries are forgotten once it has ended.
    expect(
      await db.sql`
        SELECT 1 FROM message_send_attempts WHERE message_id IN (${unreachable.id}, ${limited.id})
      `,
    ).toHaveLength(0);
  });

  it('gives a message up on its last try, and alerts, rather than leave it unsent for good', async () => {
    const { id } = await payout('given-up');
    const down = mailerOver({
      send: async () => {
        throw new EmailTransportError('Resend could not be reached', true);
      },
    });
    const job = messageSendJob(deps({ mailer: down }));
    const context = (retryCount: number) => ({
      requestId: 'req_test_give_up',
      jobId: `job_${retryCount}`,
      retryCount,
      log: createLogger({ level: 'silent' }),
      signal: new AbortController().signal,
    });
    // Before the last try the failure is thrown, so pg-boss retries it.
    await expect(job.handler({ messageId: id }, context(0))).rejects.toBeInstanceOf(
      EmailTransportError,
    );
    expect(await row(id)).toMatchObject({ sent_at: null, cancelled_at: null });
    // On the last try the message is finished as send_failed, once, with an alert.
    await job.handler({ messageId: id }, context(MESSAGE_SEND_POLICY.retryLimit));
    expect(await row(id)).toMatchObject({ sent_at: null, cancel_reason: 'send_failed' });
    expect(alerts.map((a) => a.key)).toEqual(['message_send_failed:test.payout']);
    expect(await giveUpMessage(deps(), id, new Error('again'))).toBe('done');
  });

  it('records a give-up even when the founders cannot be emailed, and alerts once they can', async () => {
    const { id } = await payout('give-up-mail-down');
    let mailWorks = false;
    const notified: string[] = [];
    const real = createAlerter(db.sql, async (incident) => {
      if (!mailWorks) throw new Error('no founder could be emailed');
      notified.push(incident.key);
    });
    const down = mailerOver({
      send: async () => {
        throw new EmailTransportError('Resend could not be reached', true);
      },
    });
    const job = messageSendJob(deps({ mailer: down, alerter: real }));
    const lastTry = {
      requestId: 'req_test_mail_down',
      jobId: 'job_last',
      retryCount: MESSAGE_SEND_POLICY.retryLimit,
      log: createLogger({ level: 'silent' }),
      signal: new AbortController().signal,
    };
    // The job ends failed (the watchdog reports it), but the message is finished.
    await expect(job.handler({ messageId: id }, lastTry)).rejects.toThrow(
      'no founder could be emailed',
    );
    expect(await row(id)).toMatchObject({ sent_at: null, cancel_reason: 'send_failed' });
    // Once mail works, the incident is told (here by the next send of the template clearing it).
    mailWorks = true;
    const again = await payout('give-up-mail-back');
    expect((await sendQueuedMessage(deps({ alerter: real }), again.id)).status).toBe('sent');
    expect(notified).toEqual(['message_send_failed:test.payout']);
    const open = await db.sql`
      SELECT 1 FROM alert_incidents
      WHERE key = 'message_send_failed:test.payout' AND cleared_at IS NULL
    `;
    expect(open).toHaveLength(0);
  });

  it('alerts each outage: a template that sends again ends its failure incident', async () => {
    const notified: string[] = [];
    const real = createAlerter(db.sql, async (incident) => {
      notified.push(incident.key);
    });
    const down = mailerOver({
      send: async () => {
        throw new EmailTransportError('Resend could not be reached', true);
      },
    });
    for (const outage of ['one', 'two']) {
      const { id } = await payout(`outage-${outage}`);
      // A try Resend may have taken, then the give-up.
      await expect(sendQueuedMessage(deps({ mailer: down, alerter: real }), id)).rejects.toThrow(
        'Resend could not be reached',
      );
      expect(
        await giveUpMessage(deps({ mailer: down, alerter: real }), id, new Error('down')),
      ).toBe('given_up');
      const { id: next } = await payout(`after-${outage}`);
      expect((await sendQueuedMessage(deps({ alerter: real }), next)).status).toBe('sent');
    }
    expect(notified).toEqual([
      'message_send_failed:test.payout',
      'message_send_failed:test.payout',
    ]);
  });

  it('on the last try, waits for an earlier try still holding the message, then finishes it', async () => {
    const { id } = await payout('held-on-last-try');
    // The earlier try asked Resend: its record stands.
    await db.sql`INSERT INTO message_send_attempts (message_id, started_at) VALUES (${id}, now())`;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM messages WHERE id = ${id} FOR UPDATE`;
      locked();
      await released;
    });
    await isLocked;
    const givingUp = giveUpMessage(deps(), id, new Error('down'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await holder;
    expect(await givingUp).toBe('given_up');
    expect(await row(id)).toMatchObject({ cancel_reason: 'send_failed' });
  });

  it('gives up a message Resend never took as refused, not as possibly received', async () => {
    const { id } = await payout('only-rate-limited');
    const limited = mailerOver({
      send: async () => {
        throw new EmailTransportError('Resend rate limited it (429)', true, 429);
      },
    });
    for (let tries = 0; tries <= MESSAGE_SEND_POLICY.retryLimit; tries += 1) {
      await expect(sendQueuedMessage(deps({ mailer: limited }), id, tries)).rejects.toThrow('429');
    }
    expect(await giveUpMessage(deps(), id, new Error('429'))).toBe('given_up');
    expect(await row(id)).toMatchObject({ sent_at: null, cancel_reason: 'refused' });
    expect(alerts.map((a) => a.key)).toEqual(['message_refused:test.payout']);
    expect(await db.sql`SELECT 1 FROM message_send_attempts WHERE message_id = ${id}`).toHaveLength(
      0,
    );
  });

  it('withdraws a try the mailer failed before asking Resend (its own lookup failed)', async () => {
    const { id } = await payout('lookup-failed');
    const broken: Mailer = {
      send: () => Promise.reject(new Error('Connection terminated unexpectedly')),
    };
    await expect(sendQueuedMessage(deps({ mailer: broken }), id)).rejects.toThrow(
      'Connection terminated',
    );
    expect(transport.sent).toHaveLength(0);
    const standing = await db.sql`
      SELECT 1 FROM message_send_attempts WHERE message_id = ${id} AND NOT withdrawn
    `;
    expect(standing).toHaveLength(0);
  });

  it('tells the founders of a refusal once, even when its retry comes after the template sent again', async () => {
    let mailWorks = false;
    const notified: string[] = [];
    const real = createAlerter(db.sql, async (incident) => {
      if (!mailWorks) throw new Error('the founders could not be emailed');
      notified.push(incident.key);
    });
    const picky = (key: string) =>
      queue({
        kind: 'payout_notice',
        recipient: CREATOR_EMAIL,
        creatorId,
        templateId: 'test.picky',
        idempotencyKey: `payout:${key}`,
      });
    const bad = await picky('once:bad');
    // The refusal is kept; its alert cannot go yet, so the job will retry.
    await expect(sendQueuedMessage(deps({ alerter: real }), bad.id)).rejects.toThrow(
      'the founders could not be emailed',
    );
    // Mail works again, and another message of the template goes: the incident is told and closed.
    mailWorks = true;
    const good = await picky('once:good');
    expect((await sendQueuedMessage(deps({ alerter: real }), good.id)).status).toBe('sent');
    // The refused message's retry raises nothing more.
    expect(await sendQueuedMessage(deps({ alerter: real }), bad.id, 1)).toEqual({
      status: 'already_done',
    });
    expect(notified).toEqual(['message_refused:test.picky']);
    const open = await db.sql`
      SELECT 1 FROM alert_incidents WHERE key = 'message_refused:test.picky' AND cleared_at IS NULL
    `;
    expect(open).toHaveLength(0);
  });

  it('takes mail somebody waits for before a batch that was queued first', async () => {
    const boss = createBoss(db.url, { pgOptions: '-c role=sp_app' });
    await boss.start();
    try {
      const job = messageSendJob(deps());
      await boss.createQueue(MESSAGE_SEND_JOB);
      const realQueue = transactionalQueue(boss, [job as never]);
      const to = { recipient: CREATOR_EMAIL, creatorId };
      const queued = async (kind: 'recap' | 'payout_notice' | 'confirm', key: string) =>
        (
          await queue(
            { ...to, kind, templateId: `test.${kind}`, idempotencyKey: `order:${key}` },
            realQueue,
          )
        ).id;
      const batch = [
        await queued('recap', '1'),
        await queued('payout_notice', '2'),
        await queued('recap', '3'),
      ];
      const awaited = [await queued('confirm', '4'), await queued('confirm', '5')];
      const last = await queued('recap', '6');

      const taken: string[] = [];
      for (;;) {
        const [next] = await boss.fetch<{ payload: { messageId: string } }>(MESSAGE_SEND_JOB);
        if (!next) break;
        taken.push(next.data.payload.messageId);
      }
      expect(taken).toEqual([...awaited, ...batch, last]);
    } finally {
      await boss.stop({ graceful: false });
      await db.sql`DELETE FROM pgboss.job WHERE name = ${MESSAGE_SEND_JOB}`;
    }
  });

  it('keeps up with a rush, two at once on a connection each and no third (M2 review)', async () => {
    // As many connections as emails at a time: a send that asked for a second one would wait for ever.
    const pool = postgres(db.url, {
      prepare: false,
      max: SEND_PACE.concurrency,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    let [atOnce, most] = [0, 0];
    const resend: EmailTransport = {
      async send(message) {
        atOnce += 1;
        most = Math.max(most, atOnce);
        await new Promise((resolve) => setTimeout(resolve, 200));
        atOnce -= 1;
        return transport.send(message);
      },
    };
    const mailer = createMailer({
      ...{ transport: resend, senders, company },
      recipient: (email) => recipientState(pool, email),
    });
    const boss = createBoss(db.url, { pgOptions: '-c role=sp_app' });
    await boss.start();
    try {
      const job = messageSendJob(deps({ sql: pool, mailer }));
      await registerJobs(boss, [job as never], createLogger({ level: 'fatal' }));
      const realQueue = transactionalQueue(boss, [job as never]);
      const rush = 16;
      const began = Date.now();
      for (let one = 0; one < rush; one += 1) {
        await queue(
          {
            ...{ kind: 'payout_notice', recipient: CREATOR_EMAIL, creatorId },
            ...{ templateId: 'test.payout', idempotencyKey: `rush:${one}` },
          },
          realQueue,
        );
      }
      const sent = async () => {
        const [counted] = await db.sql<{ sent: number }[]>`
          SELECT count(provider_id)::int AS sent FROM messages WHERE idempotency_key LIKE 'rush:%'
        `;
        return counted?.sent;
      };
      // Four seconds at the job's own pace. One every two seconds took half a minute.
      while ((await sent()) !== rush && Date.now() - began < 20_000) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(await sent()).toBe(rush);
      expect(most).toBe(SEND_PACE.concurrency);
    } finally {
      await boss.stop({ graceful: false });
      await pool.end({ timeout: 1 });
    }
  }, 40_000);

  it('runs end to end on pg-boss: the row and its job are queued together, and the worker sends it', async () => {
    const lines: string[] = [];
    const log = createLogger(
      { level: 'info', base: { service: 'worker' } },
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    );
    const boss = createBoss(db.url, { pgOptions: '-c role=sp_app' });
    await boss.start();
    try {
      const job = messageSendJob(deps());
      // The worker creates its queues when it registers its jobs, before anything is queued.
      await registerJobs(boss, [job as never], log, { pollingIntervalSeconds: 0.5 });
      const realQueue = transactionalQueue(boss, [job as never]);
      const jobs = async () =>
        (await db.sql`SELECT id FROM pgboss.job WHERE name = ${MESSAGE_SEND_JOB}`).length;
      const before = await jobs();
      // A transaction that rolls back leaves neither the row nor the job.
      await expect(
        app.begin(async (tx) => {
          await queueMessage(tx, realQueue, {
            kind: 'payout_notice',
            recipient: CREATOR_EMAIL,
            creatorId,
            templateId: 'test.payout',
            idempotencyKey: 'payout:rolled-back',
            requestId: 'req_rolled_back',
          });
          throw new Error('the caller failed');
        }),
      ).rejects.toThrow('the caller failed');
      expect(
        await db.sql`SELECT 1 FROM messages WHERE idempotency_key = 'payout:rolled-back'`,
      ).toHaveLength(0);
      expect(await jobs()).toBe(before);

      const { id } = await queue(
        {
          kind: 'payout_notice',
          recipient: CREATOR_EMAIL,
          creatorId,
          templateId: 'test.payout',
          idempotencyKey: 'payout:end-to-end',
        },
        realQueue,
      );
      // Sent, and the job has logged it (the log line comes after the send's commit).
      const logged = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      const done = () =>
        logged().some((l) => l.msg === 'message send' && l.requestId === 'req_test_queue');
      const started = Date.now();
      while (!(await row(id))?.provider_id || !done()) {
        if (Date.now() - started > 15_000) throw new Error('not sent and logged within 15 s');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(transport.sent.map((m) => m.idempotencyKey)).toEqual(['payout:end-to-end']);
      // The log names the message, never the address.
      expect(lines.join('')).not.toContain(CREATOR_EMAIL);
    } finally {
      await boss.stop({ graceful: false });
    }
  }, 30_000);
});
