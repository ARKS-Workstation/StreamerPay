import { randomUUID } from 'node:crypto';

import {
  applyResendEvent,
  approveVariant,
  createAlerter,
  retireVariant,
  createLeadWave,
  listVariants,
  migrate,
  queueMessage,
  recipientState,
  recordLeadEngaged,
  saveVariantDraft,
  setSwitch,
  settleReply,
  setWavePaused,
  storeProviderEvent,
  storeReply,
  unsubscribeAddress,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import {
  createLogger,
  generateKeyEntry,
  normalizeEmail,
  parseKeyring,
  readLeadToken,
} from '@sp/domain';
import { E1_DRAFT, E2_DRAFT } from '@sp/emails';
import {
  createMailer,
  EmailTransportError,
  memoryTransport,
  type MemoryTransport,
} from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { giveUpMessage, messageSendJob, sendQueuedMessage, type SendDeps } from './messages';
import {
  runSequenceTick,
  SEQUENCE_PROBE_MINUTES,
  SEQUENCE_STEP_ATTEMPTS,
  waitingAlertKey,
  type TickResult,
} from './sequence';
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
const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const MINUTE = 60_000;
const DAY = 86_400_000;

/**
 * The pre-engagement sequence (plan 11.2, T31, P21, AT-47) on a real database as the app role:
 * the sequence job queues each step at its time, the send job sends it with the real E1 and E2
 * templates through the in-memory transport, and a clock the test moves stands in for time.
 */
describe('the pre-engagement sequence (plan 11.2, T31)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let founderId = '';
  let transport: MemoryTransport;
  /** While true, Resend refuses every email as our account's fault (a 403). */
  let refusing = false;
  /** While true, Resend cannot be reached: every send fails in a way a retry could fix. */
  let down = false;
  /** What the fake Resend answered first for each idempotency key. */
  const firstAnswers = new Map<string, { id: string }>();
  /** While true, Resend accepts an email but its answer is lost on the way back. */
  let losingAnswers = false;
  let alerts: Alert[];
  let cleared: string[];
  let now = new Date('2026-12-14T09:00:00Z');
  const jobs: string[] = [];
  const queue: TransactionalQueue = {
    send: async (_name, envelope) => {
      jobs.push((envelope.payload as { messageId: string }).messageId);
      return `job_${jobs.length}`;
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
  const sendDeps = (over: Partial<SendDeps> = {}): SendDeps => ({
    sql: app,
    mailer: createMailer({
      transport: {
        send: async (message) => {
          if (refusing) {
            throw new EmailTransportError('Resend refused the message (403)', false, 403);
          }
          if (down) throw new EmailTransportError('Resend could not be reached', true);
          // Like Resend, one email per idempotency key: a repeat gets the first answer.
          const earlier = firstAnswers.get(message.idempotencyKey);
          if (earlier) return earlier;
          const result = await transport.send(message);
          firstAnswers.set(message.idempotencyKey, result);
          if (losingAnswers) throw new EmailTransportError('Resend could not be reached', true);
          return result;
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
    ...over,
  });

  /** Runs the sequence job at the clock, without sending what it queued. */
  const tickOnly = (batch?: number): Promise<TickResult> =>
    runSequenceTick(
      { sql: app, queue, alerter, clock: () => now, ...(batch ? { batch } : {}) },
      'schedule.sequence-tick',
    );
  /** Send jobs that failed in a way a retry could fix, with their tries so far, to run again. */
  const retries: { id: string; tries: number }[] = [];
  /** Runs every queued send job at the clock; one that throws is kept for a retry. */
  /** Held messages that were deferred to a new job, as the send job's `defer` does. */
  const deferred: string[] = [];
  const drain = async () => {
    while (jobs.length > 0) {
      const id = jobs.shift() ?? '';
      try {
        const outcome = await sendQueuedMessage(sendDeps(), id);
        if (outcome.status === 'held') deferred.push(id);
      } catch {
        retries.push({ id, tries: 1 });
      }
    }
  };
  /** Runs the kept retries once each, as pg-boss would after its backoff. */
  const retry = async () => {
    for (const job of retries.splice(0)) {
      try {
        const outcome = await sendQueuedMessage(sendDeps(), job.id, job.tries);
        if (outcome.status === 'held') deferred.push(job.id);
      } catch {
        retries.push({ id: job.id, tries: job.tries + 1 });
      }
    }
  };
  /** Runs the deferred jobs once each: new jobs, so they start with no earlier tries. */
  const recheck = async () => {
    for (const id of deferred.splice(0)) {
      try {
        const outcome = await sendQueuedMessage(sendDeps(), id);
        if (outcome.status === 'held') deferred.push(id);
      } catch {
        // The deferred job's own retries take it from here.
        retries.push({ id, tries: 1 });
      }
    }
  };
  /** The sequence job, then the send jobs it queued: what a minute of the worker does. */
  const tick = async (batch?: number) => {
    const result = await tickOnly(batch);
    await drain();
    return result;
  };
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };

  let counter = 0;
  /** A lead imported with a form date (or none), in a wave starting at the clock. */
  const leadInWave = async (formDate: string | null = '2026-11-12', startsAt = now) => {
    counter += 1;
    const email = `streamer.${counter}@gmail.com`;
    const [lead] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, form_date)
      VALUES (${email}, ${normalizeEmail(email)}, '01900000-0000-7000-8000-0000000000c1', true,
              ${formDate})
      RETURNING id
    `;
    const id = lead?.id ?? '';
    await app.begin((tx) => createLeadWave(tx, { startsAt, leadIds: [id], createdBy: null, now }));
    return { id, email };
  };
  const sentTo = (email: string) => transport.sent.filter((m) => m.to === email);
  const messagesOf = (leadId: string) =>
    db.sql<
      {
        id: string;
        sequence_step: number;
        template_id: string;
        variant_id: string;
        sent_at: Date | null;
        cancel_reason: string | null;
      }[]
    >`
      SELECT id, sequence_step, template_id, variant_id, sent_at, cancel_reason
      FROM messages WHERE lead_id = ${leadId} ORDER BY sequence_step, created_at, id
    `;
  const statusOf = async (leadId: string) =>
    (await db.sql<{ status: string }[]>`SELECT status FROM leads WHERE id = ${leadId}`)[0]?.status;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('alex@example.test', 'alex@example.test')
      RETURNING id
    `;
    founderId = user?.id ?? '';
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    // The seeded E1 and E2 drafts (M1a.15), approved and signed as M1a.17 will.
    for (const step of ['e1', 'e2']) {
      const draft = (await listVariants(db.sql)).find(
        (variant) => variant.step === step && variant.status === 'draft',
      );
      if (!draft) throw new Error(`no draft of ${step}`);
      await approveVariant(db.sql, draft.id, draft, {
        founderId,
        signature: 'Alex',
        reason: 'Approved for the test wave',
      });
    }
  }, DATABASE_HOOK_TIMEOUT_MS);

  beforeEach(() => {
    transport = memoryTransport();
    refusing = false;
    down = false;
    losingAnswers = false;
    retries.length = 0;
    deferred.length = 0;
    alerts = [];
    cleared = [];
    jobs.length = 0;
  });

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('AT-47 sends E1 on the wave’s day 0 and E2 on day 4, never E3 by date, never a fourth', async () => {
    const start = new Date(now.getTime() + 10 * MINUTE);
    const lead = await leadInWave('2026-11-12', start);

    // Before the wave starts: nothing.
    await tick();
    expect(sentTo(lead.email)).toHaveLength(0);
    expect(await statusOf(lead.id)).toBe('imported');

    // Day 0: E1, from the lead sender, with the form date, the horror figure and one button.
    now = start;
    await tick();
    const [e1] = sentTo(lead.email);
    expect(e1?.from).toBe(senders.lead);
    expect(e1?.subject).toBe(E1_DRAFT.subject);
    expect(e1?.text).toContain('Nov 12');
    expect(e1?.text).toContain('about $7.62 a copy');
    expect(e1?.text).toContain('Alex');
    expect(e1?.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    // One button: one link to /join (the other copy of its label is Outlook's version of it).
    expect(e1?.html.match(/<a[^>]+class="sp-button"/g)).toHaveLength(1);
    expect(e1?.html.match(/<a[^>]+href="https:\/\/streamerpay\.example\/join\?/g)).toHaveLength(1);
    expect(await statusOf(lead.id)).toBe('in_sequence');
    // The button carries the signed lead token, naming this lead and this email.
    const href = /href="(https:\/\/streamerpay\.example\/join\?t=[^"]+)"/.exec(e1?.html ?? '')?.[1];
    const token = new URL(href ?? 'https://x.example').searchParams.get('t');
    const [first] = await messagesOf(lead.id);
    expect(readLeadToken(sealing, token)).toEqual({ leadId: lead.id, messageId: first?.id });

    // A minute later, and until just before day 4: nothing more.
    advance(MINUTE);
    await tick();
    now = new Date(start.getTime() + 4 * DAY - MINUTE);
    await tick();
    expect(sentTo(lead.email)).toHaveLength(1);

    // Day 4: E2.
    advance(MINUTE);
    await tick();
    expect(sentTo(lead.email).map((m) => m.subject)).toEqual([E1_DRAFT.subject, E2_DRAFT.subject]);

    // Every day for two months: no E3 by date, no third email at all.
    for (let day = 5; day <= 60; day += 1) {
      now = new Date(start.getTime() + day * DAY);
      await tick();
    }
    expect(sentTo(lead.email)).toHaveLength(2);
    expect((await messagesOf(lead.id)).map((m) => [m.sequence_step, m.template_id])).toEqual([
      [1, 'lead.e1'],
      [2, 'lead.e2'],
    ]);

    // The database refuses a step twice and a fourth step, whoever asks (T31).
    const [e1Row] = await messagesOf(lead.id);
    await expect(
      app`
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key)
        VALUES (${lead.email}, ${lead.id}, 'sequence', 1, 'lead.e1', ${`again:${lead.id}`})
      `,
    ).rejects.toThrow(/messages_lead_id_sequence_step_key/);
    await expect(
      app`
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key)
        VALUES (${lead.email}, ${lead.id}, 'sequence', 4, 'lead.e4', ${`fourth:${lead.id}`})
      `,
    ).rejects.toThrow(/messages_sequence_step_check/);
    expect(e1Row?.variant_id).toBeTruthy();
  });

  it('holds every step while the lead_waves switch is off', async () => {
    const lead = await leadInWave();
    await setSwitch(db.sql, 'lead_waves', false, { founderId, reason: 'Hold the wave', now });
    expect(await tick()).toMatchObject({ paused: true, queued: [] });
    expect(sentTo(lead.email)).toHaveLength(0);
    await setSwitch(db.sql, 'lead_waves', true, { founderId, reason: 'Go on', now });
    advance(MINUTE);
    await tick();
    expect(sentTo(lead.email)).toHaveLength(1);
  });

  /** Each way a sequence stops (11.2), as the part of the system that records it will. */
  const STOPS: {
    name: string;
    stop: (lead: { id: string; email: string }) => Promise<unknown>;
    status: string;
    reason: string;
  }[] = [
    {
      name: 'engagement (a human reply or a completed sign-in)',
      stop: (lead) => db.sql`
        INSERT INTO funnel_events (subject_id, event, occurred_at, source)
        VALUES (${lead.id}, 'lead.engaged', ${now}, 'reply_classifier')
      `,
      status: 'in_sequence',
      reason: 'streamer_action',
    },
    {
      name: 'sign-up, linked to the lead',
      stop: async (lead) => {
        const [user] = await db.sql<{ id: string }[]>`
          INSERT INTO users (email, email_normalized)
          VALUES (${`twitch.${lead.id}@example.test`}, ${`twitch.${lead.id}@example.test`})
          RETURNING id
        `;
        const [creator] = await db.sql<{ id: string }[]>`
          INSERT INTO creators (user_id, handle)
          VALUES (${user?.id ?? ''}, ${`s${lead.id.slice(-8)}`}) RETURNING id
        `;
        await db.sql`
          UPDATE leads SET creator_id = ${creator?.id ?? ''}, status = 'signed_up'
          WHERE id = ${lead.id}
        `;
      },
      status: 'signed_up',
      reason: 'streamer_action',
    },
    {
      name: 'sign-up with the same address, not yet linked to the lead',
      stop: async (lead) => {
        const [user] = await db.sql<{ id: string }[]>`
          INSERT INTO users (email, email_normalized)
          VALUES (${lead.email}, ${normalizeEmail(lead.email)}) RETURNING id
        `;
        await db.sql`
          INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${`u${lead.id.slice(-8)}`})
        `;
      },
      status: 'in_sequence',
      reason: 'streamer_action',
    },
    {
      name: 'unsubscribe',
      stop: (lead) => unsubscribeAddress(app, lead.email, { source: 'one_click', now }),
      status: 'unsubscribed',
      reason: 'unsubscribed',
    },
    {
      name: 'bounce',
      stop: (lead) => resendEvent(lead.email, 'bounce'),
      status: 'bounced',
      reason: 'bounce',
    },
    {
      name: 'complaint',
      stop: (lead) => resendEvent(lead.email, 'complaint'),
      status: 'complained',
      reason: 'complaint',
    },
    {
      name: '"not a streamer"',
      stop: (lead) => db.sql`UPDATE leads SET status = 'not_a_streamer' WHERE id = ${lead.id}`,
      status: 'not_a_streamer',
      reason: 'not_a_streamer',
    },
  ];
  /** About the last email they got from us, if any. */
  const resendEvent = async (email: string, reason: 'bounce' | 'complaint') => {
    const eventId = `evt_${reason}_${email.replace(/\W/g, '_')}`;
    const [last] = await db.sql<{ provider_id: string }[]>`
      SELECT provider_id FROM messages WHERE recipient = ${email} AND provider_id IS NOT NULL
      ORDER BY sent_at DESC LIMIT 1
    `;
    await storeProviderEvent(db.sql, {
      provider: 'resend',
      eventId,
      type: reason === 'bounce' ? 'email.bounced' : 'email.complained',
      payload: {},
      now,
    });
    await applyResendEvent(
      app,
      eventId,
      () => ({ reason, recipients: [email], emailId: last?.provider_id ?? null }),
      now,
    );
  };

  for (const { name, stop, status } of STOPS) {
    it(`stops at ${name}: no E2 on day 4 or after`, async () => {
      const lead = await leadInWave();
      await tick();
      expect(sentTo(lead.email)).toHaveLength(1);
      advance(DAY);
      await stop(lead);
      expect(await statusOf(lead.id)).toBe(status);
      for (let day = 2; day <= 14; day += 1) {
        advance(DAY);
        await tick();
      }
      expect(sentTo(lead.email)).toHaveLength(1);
      expect((await messagesOf(lead.id)).map((m) => m.sequence_step)).toEqual([1]);
    });
  }

  it('stops before E1 too: a stopped lead in a wave never gets its first email', async () => {
    const lead = await leadInWave('2026-11-12', new Date(now.getTime() + DAY));
    await unsubscribeAddress(app, lead.email, { source: 'footer', now });
    advance(2 * DAY);
    await tick();
    expect(sentTo(lead.email)).toHaveLength(0);
    expect(await messagesOf(lead.id)).toEqual([]);
  });

  for (const { name, stop, reason } of STOPS) {
    it(`M1a exit: an E2 already queued is not sent after ${name}, checked within 1 minute`, async () => {
      const lead = await leadInWave();
      await tick();
      now = new Date(now.getTime() + 4 * DAY);
      // The sequence job queues E2; the stop lands before its send job runs.
      const queued = await tickOnly();
      expect(queued.queued.filter((q) => q.leadId === lead.id)).toHaveLength(1);
      advance(10_000);
      const stoppedAt = now;
      await stop(lead);
      advance(50_000);
      await drain();
      const [, e2] = await messagesOf(lead.id);
      expect(e2).toMatchObject({ sent_at: null, cancel_reason: reason });
      // A week of the worker after the stop: no sequence email at all.
      for (let minute = 0; minute < 3; minute += 1) {
        advance(MINUTE);
        await tick();
      }
      advance(7 * DAY);
      await tick();
      const after = (await messagesOf(lead.id)).filter(
        (m) => m.sent_at && m.sent_at.getTime() >= stoppedAt.getTime(),
      );
      expect(after).toEqual([]);
      expect(sentTo(lead.email)).toHaveLength(1);
    });
  }

  it('refuses to send a sequence email whose variant was never approved, and alerts', async () => {
    const lead = await leadInWave(null, new Date(now.getTime() + 365 * DAY));
    const [draft] = await db.sql<{ id: string }[]>`
      INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
      VALUES ('e1', 1, 'Not approved', 'Never sent', 'First.\n\nSecond.') RETURNING id
    `;
    const { id } = await app.begin((tx) =>
      queueMessage(tx, queue, {
        kind: 'lead',
        recipient: lead.email,
        templateId: 'lead.e1',
        idempotencyKey: `sequence:e1:${lead.id}`,
        leadId: lead.id,
        sequenceStep: 1,
        variantId: draft?.id ?? '',
        requestId: 'req_test_draft',
      }),
    );
    await drain();
    expect(sentTo(lead.email)).toHaveLength(0);
    expect((await messagesOf(lead.id))[0]).toMatchObject({ id, cancel_reason: 'refused' });
    expect(alerts).toEqual([expect.objectContaining({ key: 'message_refused:lead.e1' })]);
    // The refusal holds E1 for a while; then one lead goes as a probe, and E1 opens again.
    const waiting = await leadInWave();
    advance(MINUTE);
    expect(await tick()).toMatchObject({ held: [1], queued: [] });
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    expect((await tick()).queued).toEqual([
      expect.objectContaining({ leadId: waiting.id, step: 1, attempt: 1 }),
    ]);
    expect(sentTo(waiting.email)).toHaveLength(1);
  });

  it('keeps a lead in its wave once its sequence has begun, and only imported leads join one', async () => {
    const lead = await leadInWave();
    await tick();
    const other = await app.begin((tx) =>
      createLeadWave(tx, { startsAt: now, leadIds: [lead.id], createdBy: founderId, now }),
    );
    expect(other.leadIds).toEqual([]);
    await expect(
      db.sql`UPDATE leads SET wave_id = ${other.id} WHERE id = ${lead.id}`,
    ).rejects.toThrow(/keeps its wave/);
  });

  /** Two stops that change the lead row, committed while the send job waits for that row. */
  const ROW_STOPS: {
    name: string;
    stop: (tx: postgres.TransactionSql, leadId: string) => Promise<unknown>;
    reason: string;
  }[] = [
    {
      name: '"not a streamer"',
      stop: (tx, leadId) => tx`UPDATE leads SET status = 'not_a_streamer' WHERE id = ${leadId}`,
      reason: 'not_a_streamer',
    },
    {
      name: 'a sign-up linking the lead',
      stop: async (tx, leadId) => {
        const [user] = await tx<{ id: string }[]>`
          INSERT INTO users (email, email_normalized)
          VALUES (${`linked.${leadId}@example.test`}, ${`linked.${leadId}@example.test`})
          RETURNING id
        `;
        const [creator] = await tx<{ id: string }[]>`
          INSERT INTO creators (user_id, handle)
          VALUES (${user?.id ?? ''}, ${`l${leadId.slice(-8)}`}) RETURNING id
        `;
        await tx`
          UPDATE leads SET creator_id = ${creator?.id ?? ''}, status = 'signed_up'
          WHERE id = ${leadId}
        `;
      },
      reason: 'streamer_action',
    },
  ];

  for (const { name, stop, reason } of ROW_STOPS) {
    it(`M1a exit: an E2 whose send waits on ${name} committing is not sent`, async () => {
      const lead = await leadInWave();
      await tick();
      advance(4 * DAY);
      await tickOnly();
      const [, e2] = await messagesOf(lead.id);
      expect(e2?.sent_at).toBeNull();
      // This E2's send job runs below; every other job of the run goes now.
      jobs.splice(jobs.indexOf(e2?.id ?? ''), 1);
      await drain();

      // The stop takes the lead row and holds it; the send job reaches the row and waits.
      let commit!: () => void;
      const held = new Promise<void>((resolve) => (commit = resolve));
      let changed!: () => void;
      const didChange = new Promise<void>((resolve) => (changed = resolve));
      const stopping = db.sql.begin(async (tx) => {
        await stop(tx, lead.id);
        changed();
        await held;
      });
      await didChange;
      const sending = sendQueuedMessage(sendDeps(), e2?.id ?? '');
      for (let i = 0; i < 100; i += 1) {
        const [row] = await db.sql<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
        `;
        if ((row?.waiting ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      commit();
      await stopping;
      expect(await sending).toEqual({ status: 'cancelled', reason });
      expect(sentTo(lead.email).map((m) => m.subject)).toEqual([E1_DRAFT.subject]);
    });
  }

  it('never lets leads no variant fits hold up E2s or later waves, and counts every one', async () => {
    // A lead whose E1 went four days ago, many undated leads in a wave since, and a dated lead
    // in a later wave; only the dated E1 is approved, and each step takes two leads a run.
    const mid = await leadInWave();
    await tick();
    advance(4 * DAY);
    const undated = [];
    for (let i = 0; i < 11; i += 1) undated.push(await leadInWave(null));
    const later = await leadInWave('2026-11-30', new Date(now.getTime() + MINUTE));
    advance(MINUTE);
    alerts = [];
    cleared = [];
    const result = await tick(2);
    expect(sentTo(mid.email).map((m) => m.subject)).toEqual([E1_DRAFT.subject, E2_DRAFT.subject]);
    expect(sentTo(later.email).map((m) => m.subject)).toEqual([E1_DRAFT.subject]);
    expect(result.waiting).toEqual({ 1: 11, 2: 0, 3: 0 });
    expect(alerts.filter((a) => a.key.startsWith('sequence_waiting:'))).toEqual([
      expect.objectContaining({
        key: waitingAlertKey(1),
        detail: expect.objectContaining({ leads: 11 }),
      }),
    ]);
    expect(cleared).toContain(waitingAlertKey(2));
    expect(cleared).not.toContain(waitingAlertKey(1));
    for (const lead of undated) expect(await messagesOf(lead.id)).toEqual([]);
  });

  it('holds a step after Resend refuses it, probes, and tries the refused leads again once it works', async () => {
    const leads = [await leadInWave(), await leadInWave(), await leadInWave()];
    // Our Resend key is refused: the first run's emails are refused and alerted, never sent.
    refusing = true;
    await tick();
    for (const lead of leads) {
      expect((await messagesOf(lead.id)).map((m) => m.cancel_reason)).toEqual(['refused']);
    }
    expect(alerts.map((a) => a.key)).toContain('message_refused:lead.e1');
    // The step is held: no lead is spent while the fault lasts.
    advance(MINUTE);
    expect(await tick()).toMatchObject({ held: [1], queued: [] });
    // After the hold, one probe; it is refused too, and the step holds again.
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    const probe = await tick();
    expect(probe.queued).toHaveLength(1);
    expect(probe.queued[0]).toMatchObject({ step: 1, attempt: 2 });
    advance(MINUTE);
    expect(await tick()).toMatchObject({ held: [1], queued: [] });
    // The key is fixed: the next probe goes out, and the step opens for the rest.
    refusing = false;
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    expect((await tick()).queued).toHaveLength(1);
    advance(MINUTE);
    await tick();
    for (const lead of leads) {
      expect(sentTo(lead.email).map((m) => m.subject)).toEqual([E1_DRAFT.subject]);
    }
    // E2 follows four days after each lead's E1 was sent, as for any lead.
    advance(4 * DAY);
    await tick();
    for (const lead of leads) expect(sentTo(lead.email)).toHaveLength(2);
  });

  it(`gives a step up after ${SEQUENCE_STEP_ATTEMPTS} refused tries`, async () => {
    const lead = await leadInWave();
    for (let attempt = 1; attempt <= SEQUENCE_STEP_ATTEMPTS; attempt += 1) {
      await db.sql`
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id,
                              idempotency_key, cancelled_at, cancel_reason)
        VALUES (${lead.email}, ${lead.id}, 'sequence', 1, 'lead.e1',
                ${`sequence:e1:${lead.id}:${attempt}`}, ${new Date(now.getTime() - DAY)}, 'refused')
      `;
    }
    advance(MINUTE);
    await tick();
    expect(sentTo(lead.email)).toHaveLength(0);
    expect(await messagesOf(lead.id)).toHaveLength(SEQUENCE_STEP_ATTEMPTS);
  });

  it('opens a step again when a probe is given up after every retry', async () => {
    const lead = await leadInWave();
    refusing = true;
    await tick();
    expect((await messagesOf(lead.id)).map((m) => m.cancel_reason)).toEqual(['refused']);
    // The probe's send fails until the job gives it up: the step holds, then probes again.
    refusing = false;
    down = true;
    const another = await leadInWave();
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    const probe = await tick();
    expect(probe.queued).toHaveLength(1);
    expect(retries).toHaveLength(1);
    advance(MINUTE);
    expect(await tick()).toMatchObject({ held: [1], queued: [] });
    const [given] = retries.splice(0);
    expect(await giveUpMessage(sendDeps(), given?.id ?? '', new Error('down'))).toBe('given_up');
    expect(alerts.map((a) => a.key)).toContain('message_send_failed:lead.e1');
    // Resend is back: the next probe goes, and the step opens for the rest.
    down = false;
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    expect((await tick()).queued).toHaveLength(1);
    advance(MINUTE);
    await tick();
    expect(sentTo(lead.email).length + sentTo(another.email).length).toBeGreaterThanOrEqual(1);
    const outcomes = [...(await messagesOf(lead.id)), ...(await messagesOf(another.id))].map(
      (m) => m.cancel_reason ?? 'sent',
    );
    expect(outcomes.sort()).toEqual(['refused', 'send_failed', 'sent'].sort());
  });

  it('does not wait for a message left unsent long ago once a later refusal holds the step', async () => {
    // A lead whose E1 job was lost hours ago, then a refusal of another lead.
    const stuck = await leadInWave();
    await tickOnly();
    const [lost] = await messagesOf(stuck.id);
    jobs.splice(jobs.indexOf(lost?.id ?? ''), 1);
    await drain();
    await db.sql`
      UPDATE messages SET created_at = now() - interval '5 hours'
      WHERE lead_id = ${stuck.id} AND sent_at IS NULL
    `;
    const refused = await leadInWave();
    refusing = true;
    advance(MINUTE);
    await tick();
    expect((await messagesOf(refused.id)).map((m) => m.cancel_reason)).toEqual(['refused']);
    refusing = false;
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    expect((await tick()).queued).toEqual([
      expect.objectContaining({ leadId: refused.id, attempt: 2 }),
    ]);
    expect(sentTo(refused.email)).toHaveLength(1);
  });

  it('never sends a step twice when Resend accepted an earlier try (T31, AT-47)', async () => {
    const lead = await leadInWave();
    // Try 1 is accepted but its answer is lost; try 2 is refused.
    losingAnswers = true;
    await tick();
    expect(retries).toHaveLength(1);
    losingAnswers = false;
    refusing = true;
    await retry();
    expect((await messagesOf(lead.id)).map((m) => m.cancel_reason)).toEqual(['refused_maybe_sent']);
    refusing = false;
    // The step counts as received: no other try at E1 for two weeks, and the lead got one email.
    for (let day = 1; day <= 14; day += 1) {
      advance(DAY);
      await tick();
    }
    expect(sentTo(lead.email)).toHaveLength(1);
    expect(await messagesOf(lead.id)).toHaveLength(1);
    // That refusal held E1; the next lead goes as a probe and opens it again.
    const next = await leadInWave();
    advance(MINUTE);
    await tick();
    expect(sentTo(next.email)).toHaveLength(1);
  });

  it('queues no more than one batch of a step while Resend is down', async () => {
    const wave = [];
    for (let i = 0; i < 5; i += 1) wave.push(await leadInWave());
    down = true;
    advance(MINUTE);
    expect((await tick(2)).queued).toHaveLength(2);
    // The batch is still on its way: nothing more is queued, so no more leads are spent.
    advance(MINUTE);
    expect(await tick(2)).toMatchObject({ held: [1], queued: [] });
    // Resend is back: the batch goes on its retry, and the rest follow.
    down = false;
    await retry();
    advance(MINUTE);
    await tick(2);
    advance(MINUTE);
    await tick(2);
    for (const lead of wave) expect(sentTo(lead.email)).toHaveLength(1);
  });

  it('records refusals while the founders cannot be emailed, so the step still holds', async () => {
    // The founders' alert email goes through the same Resend that refuses our key.
    const shared = createAlerter(db.sql, async () => {
      if (refusing) throw new Error('no founder could be emailed');
    });
    const leads = [await leadInWave(), await leadInWave()];
    refusing = true;
    advance(MINUTE);
    await tickOnly();
    for (const id of jobs.splice(0)) {
      await expect(sendQueuedMessage(sendDeps({ alerter: shared }), id)).rejects.toThrow(
        'no founder could be emailed',
      );
    }
    for (const lead of leads) {
      expect((await messagesOf(lead.id)).map((m) => m.cancel_reason)).toEqual(['refused']);
    }
    advance(MINUTE);
    expect(await tick()).toMatchObject({ held: [1], queued: [] });
    // Resend works again: the probe goes, and the refused leads follow.
    refusing = false;
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    await tick();
    advance(MINUTE);
    await tick();
    for (const lead of leads) expect(sentTo(lead.email)).toHaveLength(1);
  });

  it('after a refusal, does not wait for the emails queued in the same run whose jobs were lost', async () => {
    const leads = [await leadInWave(), await leadInWave(), await leadInWave()];
    advance(MINUTE);
    const run = await tickOnly(3);
    expect(run.queued).toHaveLength(3);
    // The first is refused; the other two jobs are lost (their rows stay unsent).
    refusing = true;
    await sendQueuedMessage(sendDeps(), run.queued[0]?.messageId ?? '');
    refusing = false;
    jobs.length = 0;
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    const probe = await tick();
    expect(probe.queued).toEqual([expect.objectContaining({ leadId: leads[0]?.id, attempt: 2 })]);
    expect(sentTo(leads[0]?.email ?? '')).toHaveLength(1);
    // The lost rows are their leads' E1 (never sent twice); they age out of the in-flight count.
    await db.sql`
      UPDATE messages SET created_at = now() - interval '5 hours'
      WHERE id = ANY(${run.queued.slice(1).map((q) => q.messageId)}::uuid[])
    `;
  });

  it('keeps the E2 waiting alert open through a burst of E1s', async () => {
    // The only E2 is retired, and a lead is due E2.
    const due = await leadInWave();
    await tick();
    const [e2] = await db.sql<{ id: string }[]>`
      SELECT id FROM message_variants WHERE step = 'e2' AND status = 'approved'
    `;
    await retireVariant(db.sql, e2?.id ?? '', {
      founderId,
      reason: 'Harm above twice the average',
    });
    advance(4 * DAY);
    // This lead, and the leads of earlier tests whose E1 went in the last four days.
    const waitingE2 = (await tick()).waiting[2];
    expect(waitingE2).toBeGreaterThanOrEqual(1);
    expect(alerts.map((a) => a.key)).toContain(waitingAlertKey(2));
    // A wave larger than a run's batch starts: E1 fills the run, and the E2 alert stays open.
    for (let i = 0; i < 5; i += 1) await leadInWave();
    advance(MINUTE);
    cleared = [];
    const burst = await tick(2);
    expect(burst.queued.filter((q) => q.step === 1)).toHaveLength(2);
    expect(burst.waiting[2]).toBe(waitingE2);
    expect(cleared).not.toContain(waitingAlertKey(2));
    // A founder approves a new E2: the lead gets it, and the alert clears.
    const saved = await saveVariantDraft(
      db.sql,
      { ...E2_DRAFT, subject: 'Your launch list, credited to you' },
      { founderId, reason: 'A new E2' },
    );
    const alex = { founderId, signature: 'Alex', reason: 'Reads well' };
    await approveVariant(db.sql, saved.id, saved, alex);
    advance(MINUTE);
    await tick();
    expect(sentTo(due.email).map((m) => m.subject)).toEqual([
      E1_DRAFT.subject,
      'Your launch list, credited to you',
    ]);
    expect(cleared).toContain(waitingAlertKey(2));
  });

  /** `count` leads with form dates in one wave starting at the clock. */
  const waveOf = async (count: number) => {
    const leads: { id: string; email: string }[] = [];
    for (let i = 0; i < count; i += 1) {
      counter += 1;
      const email = `wave.${counter}@gmail.com`;
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, form_date)
        VALUES (${email}, ${normalizeEmail(email)}, '01900000-0000-7000-8000-0000000000c2', true,
                '2026-11-12')
        RETURNING id
      `;
      leads.push({ id: row?.id ?? '', email });
    }
    const wave = await app.begin((tx) =>
      createLeadWave(tx, { startsAt: now, leadIds: leads.map((l) => l.id), createdBy: null, now }),
    );
    return { id: wave.id, leads };
  };

  it('pauses a wave itself when its bounces pass 3%, alerts, and goes on once a founder resumes it', async () => {
    const notified: string[] = [];
    const real = createAlerter(db.sql, async (incident) => {
      notified.push(incident.key);
    });
    const run = () =>
      runSequenceTick({ sql: app, queue, alerter: real, clock: () => now }, 'req_test_waves');
    const wave = await waveOf(20);
    advance(MINUTE);
    await run();
    await drain();
    for (const lead of wave.leads) expect(sentTo(lead.email)).toHaveLength(1);
    // One bounce in 20 emailed is 5%: the next run pauses the wave and alerts.
    const [bounced, ...rest] = wave.leads;
    await resendEvent(bounced?.email ?? '', 'bounce');
    advance(MINUTE);
    const result = await run();
    expect(result.wavesPaused).toEqual([
      expect.objectContaining({
        waveId: wave.id,
        reason: 'Paused itself: 1 bounce from 20 leads emailed (5.0%), above 3%.',
      }),
    ]);
    expect(notified.filter((key) => key.startsWith(`wave_paused:${wave.id}:`))).toHaveLength(1);
    // Day 4: the paused wave's leads get no E2.
    advance(4 * DAY);
    await run();
    await drain();
    for (const lead of rest) expect(sentTo(lead.email)).toHaveLength(1);
    // A founder resumes it: E2 goes to every lead but the one that bounced, and the alert closes.
    await setWavePaused(db.sql, wave.id, false, { founderId, reason: 'One bad address', now });
    advance(MINUTE);
    await run();
    await drain();
    for (const lead of rest) expect(sentTo(lead.email)).toHaveLength(2);
    expect(sentTo(bounced?.email ?? '')).toHaveLength(1);
    const open = await db.sql`
      SELECT 1 FROM alert_incidents
      WHERE key LIKE ${`wave_paused:${wave.id}:%`} AND cleared_at IS NULL
    `;
    expect(open).toHaveLength(0);
  });

  it('holds back an email whose wave pauses, or whose switch goes off, before it is sent', async () => {
    const wave = await waveOf(2);
    advance(MINUTE);
    // Queued, then the switch goes off before the send jobs run: both are held back.
    await tickOnly();
    await setWavePaused(db.sql, wave.id, true, { founderId, reason: 'Hold on', now });
    await drain();
    for (const lead of wave.leads) {
      expect((await messagesOf(lead.id)).map((m) => m.cancel_reason)).toEqual(['paused']);
      expect(sentTo(lead.email)).toHaveLength(0);
    }
    // Nothing more while it is paused; once resumed, each lead gets E1 once.
    advance(MINUTE);
    await tick();
    for (const lead of wave.leads) expect(sentTo(lead.email)).toHaveLength(0);
    await setWavePaused(db.sql, wave.id, false, { founderId, reason: 'Go', now });
    advance(MINUTE);
    await tick();
    for (const lead of wave.leads) expect(sentTo(lead.email)).toHaveLength(1);
    // The same for the kill switch.
    const other = await waveOf(1);
    advance(MINUTE);
    await tickOnly();
    await setSwitch(db.sql, 'lead_waves', false, { founderId, reason: 'Stop all', now });
    await drain();
    expect((await messagesOf(other.leads[0]?.id ?? '')).map((m) => m.cancel_reason)).toEqual([
      'paused',
    ]);
    await setSwitch(db.sql, 'lead_waves', true, { founderId, reason: 'Go on', now });
    advance(MINUTE);
    await tick();
    expect(sentTo(other.leads[0]?.email ?? '')).toHaveLength(1);
  });

  it('writes nothing more to a lead who wrote to us until it is settled what follows (11.3)', async () => {
    const wave = await waveOf(2);
    const [wrote, other] = wave.leads;
    if (!wrote || !other) throw new Error('two leads');
    const reply = async () => {
      const words = { subject: '', text: 'Hm', whole: false, attachments: 0, quotedFor: [] };
      const stored = await storeReply(
        app,
        { queue: { send: async () => 'job' }, sealing },
        {
          providerMessageId: `test:${randomUUID()}`,
          sender: normalizeEmail(wrote.email),
          senderCheck: 'pass',
          words,
          automatic: null,
          receivedAt: now,
        },
        { requestId: 'req_test_reply', now },
      );
      if (stored.status !== 'stored') throw new Error(stored.status);
      return stored.id;
    };
    // E1 is queued as their reply comes in: it is held back, and queued no more.
    advance(MINUTE);
    await tickOnly();
    const first = await reply();
    await drain();
    expect(sentTo(other.email)).toHaveLength(1);
    expect((await messagesOf(wrote.id)).map((m) => m.cancel_reason)).toEqual(['paused']);
    advance(DAY);
    await tick();
    expect(await messagesOf(wrote.id)).toHaveLength(1);
    // Nobody wrote it, as it turns out: the sequence goes on.
    await settleReply(app, first, now);
    await tick();
    expect(sentTo(wrote.email)).toHaveLength(1);
    // The next one is a person's: E2 waits, and then it never comes.
    const second = await reply();
    advance(4 * DAY);
    await tick();
    expect(sentTo(other.email)).toHaveLength(2);
    expect(sentTo(wrote.email)).toHaveLength(1);
    await recordLeadEngaged(app, { leadId: wrote.id, now, source: 'reply_classifier' });
    await settleReply(app, second, now);
    advance(DAY);
    await tick();
    expect(sentTo(wrote.email)).toHaveLength(1);
    expect(await statusOf(wrote.id)).toBe('engaged');
  });

  for (const hold of ['wave', 'switch'] as const) {
    it(`never sends a step twice when a ${hold} hold meets a retry of an email Resend accepted (T31)`, async () => {
      const wave = await waveOf(1);
      const lead = wave.leads[0] ?? { id: '', email: '' };
      // Try 1 is accepted but its answer is lost; then the hold comes before the retry.
      losingAnswers = true;
      advance(MINUTE);
      await tick();
      losingAnswers = false;
      expect(retries).toHaveLength(1);
      const holdOn = () =>
        hold === 'wave'
          ? setWavePaused(db.sql, wave.id, true, { founderId, reason: 'Hold', now })
          : setSwitch(db.sql, 'lead_waves', false, { founderId, reason: 'Hold', now });
      const holdOff = () =>
        hold === 'wave'
          ? setWavePaused(db.sql, wave.id, false, { founderId, reason: 'Go', now })
          : setSwitch(db.sql, 'lead_waves', true, { founderId, reason: 'Go', now });
      await holdOn();
      // The retry waits under its own key instead of being cancelled, and is checked again by new
      // jobs that spend no retries: here for twenty hours, far past the send job's retry budget.
      await retry();
      expect(retries).toHaveLength(0);
      expect(deferred).toHaveLength(1);
      for (let hour = 0; hour < 20; hour += 1) {
        advance(60 * MINUTE);
        await recheck();
      }
      expect(deferred).toHaveLength(1);
      expect((await messagesOf(lead.id)).map((m) => m.cancel_reason)).toEqual([null]);
      // Once the hold lifts, it goes under the same key, which Resend answers with the first
      // email: the lead has one E1, and no other try at it is ever queued.
      await holdOff();
      await recheck();
      expect(deferred).toHaveLength(0);
      for (let day = 0; day < 3; day += 1) {
        advance(DAY);
        await tick();
      }
      expect(sentTo(lead.email)).toHaveLength(1);
      expect((await messagesOf(lead.id)).filter((m) => m.sequence_step === 1)).toHaveLength(1);
    });
  }

  /** The tries of a lead's messages that may have reached Resend (not withdrawn). */
  const openTries = async (leadId: string) =>
    (
      await db.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM message_send_attempts a
        JOIN messages m ON m.id = a.message_id
        WHERE m.lead_id = ${leadId} AND NOT a.withdrawn
      `
    )[0]?.n ?? 0;

  it('counts a try that may have reached Resend, not one only rate limited, and cancels a held one never taken', async () => {
    // Resend cannot be reached: the email may have gone, so its try stands.
    const unreachable = await waveOf(1);
    down = true;
    advance(MINUTE);
    await tick();
    down = false;
    expect(await openTries(unreachable.leads[0]?.id ?? '')).toBe(1);
    await retry();
    // A rate limit (429) means it was not taken: its try is withdrawn. The wave then pauses
    // before the retry, which is cancelled as held back, not kept as possibly received.
    const limited = await waveOf(1);
    const lead = limited.leads[0] ?? { id: '', email: '' };
    advance(MINUTE);
    await tickOnly();
    const [row] = await messagesOf(lead.id);
    jobs.splice(jobs.indexOf(row?.id ?? ''), 1);
    await drain();
    const ratelimited = createMailer({
      transport: {
        send: async () => {
          throw new EmailTransportError('Resend rate limited the message (429)', true, 429);
        },
      },
      senders,
      company,
      recipient: (email) => recipientState(app, email),
    });
    await expect(
      sendQueuedMessage({ ...sendDeps(), mailer: ratelimited }, row?.id ?? ''),
    ).rejects.toThrow('429');
    expect(await openTries(lead.id)).toBe(0);
    await setWavePaused(db.sql, limited.id, true, { founderId, reason: 'Hold', now });
    expect(await sendQueuedMessage(sendDeps(), row?.id ?? '', 1)).toEqual({
      status: 'cancelled',
      reason: 'paused',
    });
    // A long pause loses nothing: once resumed, the lead gets E1 once.
    advance(2 * DAY);
    await setWavePaused(db.sql, limited.id, false, { founderId, reason: 'Go', now });
    advance(MINUTE);
    await tick();
    expect(sentTo(lead.email)).toHaveLength(1);
  });

  it('holds an email whose try died with the worker, since that try may have reached Resend', async () => {
    const wave = await waveOf(1);
    const lead = wave.leads[0] ?? { id: '', email: '' };
    advance(MINUTE);
    await tickOnly();
    const [row] = await messagesOf(lead.id);
    jobs.splice(jobs.indexOf(row?.id ?? ''), 1);
    await drain();
    // The worker died mid-try: its try was recorded, and nothing else.
    await db.sql`
      INSERT INTO message_send_attempts (message_id, started_at) VALUES (${row?.id ?? ''}, ${now})
    `;
    await setWavePaused(db.sql, wave.id, true, { founderId, reason: 'Hold', now });
    expect(await sendQueuedMessage(sendDeps(), row?.id ?? '', 1)).toEqual({
      status: 'held',
      hold: 'wave',
    });
    await setWavePaused(db.sql, wave.id, false, { founderId, reason: 'Go', now });
  });

  it("never sends past Resend's key window after a hold lifts, even when Resend fails at the end", async () => {
    const wave = await waveOf(1);
    const lead = wave.leads[0] ?? { id: '', email: '' };
    // Try 1 is accepted, its answer lost; the wave pauses for almost the whole window.
    losingAnswers = true;
    advance(MINUTE);
    await tick();
    losingAnswers = false;
    await setWavePaused(db.sql, wave.id, true, { founderId, reason: 'Hold', now });
    await retry();
    expect(deferred).toHaveLength(1);
    advance(22 * 60 * MINUTE + 50 * MINUTE);
    await setWavePaused(db.sql, wave.id, false, { founderId, reason: 'Go', now });
    // Resend fails from here until after the window: the send job's retries cannot send it then.
    down = true;
    await recheck();
    expect(retries).toHaveLength(1);
    advance(70 * MINUTE);
    down = false;
    await retry();
    expect((await messagesOf(lead.id)).map((m) => m.cancel_reason)).toEqual(['send_failed']);
    expect(sentTo(lead.email)).toHaveLength(1);
    // That give-up held E1 back for a probe: the next lead opens it again.
    const next = await waveOf(1);
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    await tick();
    expect(sentTo(next.leads[0]?.email ?? '')).toHaveLength(1);
  });

  it("gives a held email up past Resend's key window, counted as received and alerted", async () => {
    const wave = await waveOf(1);
    const lead = wave.leads[0] ?? { id: '', email: '' };
    losingAnswers = true;
    advance(MINUTE);
    await tick();
    losingAnswers = false;
    await setWavePaused(db.sql, wave.id, true, { founderId, reason: 'Long hold', now });
    await retry();
    expect(deferred).toHaveLength(1);
    advance(23 * 60 * MINUTE);
    await recheck();
    expect(deferred).toHaveLength(0);
    expect((await messagesOf(lead.id)).map((m) => m.cancel_reason)).toEqual(['send_failed']);
    expect(alerts.map((a) => a.key)).toContain('message_send_failed:lead.e1');
    // The step counts as received: the resumed wave never sends this lead E1 again.
    await setWavePaused(db.sql, wave.id, false, { founderId, reason: 'Go', now });
    advance(MINUTE);
    await tick();
    expect(sentTo(lead.email)).toHaveLength(1);
    // That give-up held E1 back for a probe: the next lead opens it again.
    const next = await waveOf(1);
    advance(SEQUENCE_PROBE_MINUTES * MINUTE);
    await tick();
    expect(sentTo(next.leads[0]?.email ?? '')).toHaveLength(1);
  });

  it('defers a held email to a new send job, which ends without spending a retry', async () => {
    const wave = await waveOf(1);
    losingAnswers = true;
    advance(MINUTE);
    await tick();
    losingAnswers = false;
    const [job] = retries.splice(0);
    await setWavePaused(db.sql, wave.id, true, { founderId, reason: 'Hold', now });
    const deferredJobs: { messageId: string; requestId: string }[] = [];
    const sendJob = messageSendJob({
      ...sendDeps(),
      defer: async (messageId, requestId) => {
        deferredJobs.push({ messageId, requestId });
      },
    });
    await sendJob.handler(
      { messageId: job?.id ?? '' },
      {
        requestId: 'req_test_defer',
        jobId: 'job_1',
        retryCount: 1,
        log: createLogger({ level: 'silent' }),
        signal: new AbortController().signal,
      },
    );
    expect(deferredJobs).toEqual([{ messageId: job?.id ?? '', requestId: 'req_test_defer' }]);
    await setWavePaused(db.sql, wave.id, false, { founderId, reason: 'Go', now });
  });

  it('tells the founders of a wave that paused itself even when the first notification fails, and again on a new pause', async () => {
    let mailUp = false;
    const notified: string[] = [];
    const real = createAlerter(db.sql, async (incident) => {
      if (!mailUp && incident.key.startsWith('wave_paused:')) throw new Error('mail is down');
      notified.push(incident.key);
    });
    const run = () =>
      runSequenceTick({ sql: app, queue, alerter: real, clock: () => now }, 'req_test_alerts');
    const wave = await waveOf(10);
    const mine = () => notified.filter((key) => key.startsWith(`wave_paused:${wave.id}:`));
    advance(MINUTE);
    await run().catch(() => undefined);
    await drain();
    await resendEvent(wave.leads[0]?.email ?? '', 'bounce');
    // The run pauses the wave, but the founders cannot be told: the run fails.
    advance(MINUTE);
    await expect(run()).rejects.toThrow('a wave alert could not be raised');
    expect(mine()).toHaveLength(0);
    // Mail works again: the next run tells them.
    mailUp = true;
    advance(MINUTE);
    await run();
    expect(mine()).toHaveLength(1);
    // A founder resumes it; a new bounce lands before the next run, which pauses it again and
    // tells them again, with the new count.
    await setWavePaused(db.sql, wave.id, false, { founderId, reason: 'One bad address', now });
    await resendEvent(wave.leads[1]?.email ?? '', 'bounce');
    advance(MINUTE);
    const again = await run();
    expect(again.wavesPaused).toEqual([
      expect.objectContaining({ reason: expect.stringContaining('2 bounces from 10') }),
    ]);
    expect(mine()).toHaveLength(2);
    // While it is paused, the job queues nothing for its leads: no new rows, no held-back ones.
    advance(4 * DAY);
    expect((await run()).queued.filter((q) => wave.leads.some((l) => l.id === q.leadId))).toEqual(
      [],
    );
    for (const lead of wave.leads) {
      expect((await messagesOf(lead.id)).map((m) => m.sequence_step)).toEqual([1]);
    }
  });

  it('rotates approved variants equally, and fits a lead without a form date', async () => {
    // A lead imported without a form date can get no E1 while the only E1 quotes the date.
    const undated = await leadInWave(null);
    const result = await tick();
    // This lead and the undated leads of the test above.
    expect(result.waiting[1]).toBe(12);
    expect(sentTo(undated.email)).toHaveLength(0);
    expect(alerts).toContainEqual(expect.objectContaining({ key: waitingAlertKey(1) }));

    // A founder approves a second E1 without the date: the lead gets it, and the alert clears.
    const saved = await saveVariantDraft(
      db.sql,
      {
        step: 'e1',
        subject: 'About your streams',
        preheader: 'Revenue from your streams, as promised.',
        body: 'You asked us about revenue from your streams.\n\nYou earn {{creator_share}} of each sale after sales tax and card fees.',
      },
      { founderId, reason: 'A variant for leads without a date' },
    );
    const asa = { founderId, signature: 'Åsa', reason: 'Fits all' };
    await approveVariant(db.sql, saved.id, saved, asa);
    advance(MINUTE);
    alerts = [];
    await tick();
    expect(sentTo(undated.email).map((m) => m.subject)).toEqual(['About your streams']);
    expect(cleared).toContain(waitingAlertKey(1));

    // Dated leads fit both, and the least used goes next: the dated one catches up with the
    // twelve undated leads it could not take, and from then on the two take turns.
    const dated = [];
    for (let i = 0; i < 16; i += 1) dated.push(await leadInWave());
    advance(MINUTE);
    await tick();
    const subjects = dated.map((lead) => sentTo(lead.email)[0]?.subject);
    const counts = new Map<string, number>();
    for (const subject of subjects) counts.set(subject ?? '', (counts.get(subject ?? '') ?? 0) + 1);
    // Since the newest approval, the two have taken turns: their counts differ by at most one.
    const uses = await db.sql<{ uses: number }[]>`
      SELECT count(m.id)::int AS uses
      FROM message_variants v
      LEFT JOIN messages m ON m.variant_id = v.id AND m.created_at >= (
        SELECT max(approved_at) FROM message_variants WHERE step = 'e1' AND status = 'approved'
      )
      WHERE v.step = 'e1' AND v.status = 'approved' GROUP BY v.id ORDER BY v.slot
    `;
    const [a, b] = uses.map((row) => row.uses);
    expect(a ?? 0).toBeGreaterThan(0);
    expect(Math.abs((a ?? 0) - (b ?? 0))).toBeLessThanOrEqual(1);
    expect(counts.size).toBe(2);
  });
});
