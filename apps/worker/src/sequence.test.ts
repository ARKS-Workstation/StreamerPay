import {
  applyResendEvent,
  approveVariant,
  createLeadWave,
  migrate,
  queueMessage,
  recipientState,
  saveVariantDraft,
  setSwitch,
  storeProviderEvent,
  unsubscribeAddress,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import { generateKeyEntry, normalizeEmail, parseKeyring, readLeadToken } from '@sp/domain';
import { E1_DRAFT, E2_DRAFT } from '@sp/emails';
import { createMailer, memoryTransport, type MemoryTransport } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { sendQueuedMessage, type SendDeps } from './messages';
import { runSequenceTick, waitingAlertKey, type TickResult } from './sequence';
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
  const sendDeps = (): SendDeps => ({
    sql: app,
    mailer: createMailer({
      transport,
      senders,
      company,
      recipient: (email) => recipientState(app, email),
    }),
    templates: MESSAGE_TEMPLATES,
    company,
    origin: ORIGIN,
    sealing,
    alerter,
    clock: () => now,
  });

  /** Runs the sequence job at the clock, without sending what it queued. */
  const tickOnly = (): Promise<TickResult> =>
    runSequenceTick({ sql: app, queue, alerter, clock: () => now }, 'schedule.sequence-tick');
  /** Runs every queued send job at the clock. */
  const drain = async () => {
    while (jobs.length > 0) await sendQueuedMessage(sendDeps(), jobs.shift() ?? '');
  };
  /** The sequence job, then the send jobs it queued: what a minute of the worker does. */
  const tick = async () => {
    const result = await tickOnly();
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
      FROM messages WHERE lead_id = ${leadId} ORDER BY sequence_step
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
      const [draft] = await db.sql<{ id: string }[]>`
        SELECT id FROM message_variants WHERE step = ${step} AND status = 'draft'
      `;
      await approveVariant(db.sql, draft?.id ?? '', {
        founderId,
        signature: 'Alex',
        reason: 'Approved for the test wave',
      });
    }
  }, DATABASE_HOOK_TIMEOUT_MS);

  beforeEach(() => {
    transport = memoryTransport();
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
  const resendEvent = async (email: string, reason: 'bounce' | 'complaint') => {
    const eventId = `evt_${reason}_${email.replace(/\W/g, '_')}`;
    await storeProviderEvent(db.sql, {
      provider: 'resend',
      eventId,
      type: reason === 'bounce' ? 'email.bounced' : 'email.complained',
      payload: {},
      now,
    });
    await applyResendEvent(app, eventId, () => ({ reason, recipients: [email] }), now);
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

  it('rotates approved variants equally, and fits a lead without a form date', async () => {
    // A lead imported without a form date can get no E1 while the only E1 quotes the date.
    const undated = await leadInWave(null);
    const result = await tick();
    expect(result.waiting[1]).toBe(1);
    expect(sentTo(undated.email)).toHaveLength(0);
    expect(alerts).toEqual([expect.objectContaining({ key: waitingAlertKey(1) })]);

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
    await approveVariant(db.sql, saved.id, { founderId, signature: 'Åsa', reason: 'Fits all' });
    advance(MINUTE);
    alerts = [];
    await tick();
    expect(sentTo(undated.email).map((m) => m.subject)).toEqual(['About your streams']);
    expect(cleared).toContain(waitingAlertKey(1));

    // Dated leads rotate between the two: the least used goes next.
    const dated = [];
    for (let i = 0; i < 6; i += 1) dated.push(await leadInWave());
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
