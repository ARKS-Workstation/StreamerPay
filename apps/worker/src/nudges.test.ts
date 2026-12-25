import {
  migrate,
  offerNudge,
  pauseCreatorMail,
  queueMessage,
  recipientState,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import type { NudgeWords } from '@sp/emails';
import {
  createMailer,
  EmailTransportError,
  memoryTransport,
  type EmailTransport,
  type MemoryTransport,
} from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { sendQueuedMessage, type MessageTemplates, type SendDeps } from './messages';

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

const WORDS: NudgeWords = {
  leadsWith: 'money',
  leadSlot: 'pending_total',
  subject: 'You have {{pending_total}} pending',
  preheader: 'It clears after the refund window.',
  paragraphs: ['Your last series brought in {{pending_total}}.', 'The cozy game may suit it too.'],
  button: { label: 'Open your dashboard', href: `${ORIGIN}/dashboard` },
  signature: 'Alex',
  values: { pending_total: '$41.20' },
};

/**
 * The message gate where it counts (plan 11.4; T32, T33; AT-44 to AT-46): the job that sends a
 * queued nudge, on a real database as the app's role.
 */
describe('nudges in the send job (plan 11.4)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  // A nudge's send time is never in the past for the database, so these run on the real clock.
  const NOW = new Date();
  const HOUR = 3_600_000;
  const hours = (count: number) => new Date(NOW.getTime() + count * HOUR);
  const days = (count: number) => hours(24 * count);
  let n = 0;
  let creatorId = '';
  let email = '';
  let transport: MemoryTransport;
  let alerts: Alert[];
  let words: NudgeWords;
  let whileWriting: () => Promise<unknown>;

  const queue: TransactionalQueue = { send: async () => 'job' };
  const alerter: Alerter = {
    raise: async (alert) => {
      alerts.push(alert);
      return { opened: true, notified: true } as never;
    },
    clear: async () => false,
    open: async () => [],
  };
  const templates: MessageTemplates = {
    'nudge.test': {
      kind: 'nudge',
      words: async () => {
        await whileWriting();
        return words;
      },
    },
    'service.test': {
      kind: 'payout_notice',
      render: async () => ({ subject: 'Payout sent', html: '<p>Sent</p>', text: 'Sent' }),
    },
  };
  const deps = (now: Date, inner: EmailTransport = transport): SendDeps => ({
    sql: app,
    mailer: createMailer({
      transport: inner,
      senders,
      company,
      recipient: (address) => recipientState(app, address, now),
    }),
    templates,
    company,
    origin: ORIGIN,
    ourHosts: ['streamerpay.example'],
    sealing,
    alerter,
    clock: () => now,
  });

  /** Puts a nudge in the queue at `at`, whatever the gate thinks of it by then. */
  const waiting = async (at = NOW) => {
    n += 1;
    const { id } = await app.begin((tx) =>
      queueMessage(tx, queue, {
        kind: 'nudge',
        recipient: email,
        creatorId,
        templateId: 'nudge.test',
        idempotencyKey: `nudge:test_${n}`,
        requestId: 'req_nudge',
        now: at,
      }),
    );
    return id;
  };
  const send = (id: string, now = NOW, inner?: EmailTransport) =>
    sendQueuedMessage(deps(now, inner), id);
  const row = async (id: string) =>
    (
      await db.sql<{ sent_at: Date | null; cancel_reason: string | null }[]>`
        SELECT sent_at, cancel_reason FROM messages WHERE id = ${id}
      `
    )[0];
  const setLive = (platform: string, live: boolean, maybeUntil: Date | null = null) => db.sql`
    INSERT INTO live_status (creator_id, platform, is_live, since, maybe_live_until)
    VALUES (${creatorId}, ${platform}, ${live}, ${NOW}, ${maybeUntil})
    ON CONFLICT (creator_id, platform) DO UPDATE
    SET is_live = excluded.is_live, maybe_live_until = excluded.maybe_live_until
  `;
  const HELD = { status: 'held', hold: 'live' };
  const cancelled = (reason: string) => ({ status: 'cancelled', reason });

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    n += 1;
    email = `kai${n}@example.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const [creator] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${`kai_${n}`}) RETURNING id
    `;
    creatorId = creator?.id ?? '';
    transport = memoryTransport();
    alerts = [];
    words = WORDS;
    whileWriting = async () => undefined;
  });

  it('sends a nudge that passes as a Note, its figures from slots, with a way out', async () => {
    const id = await waiting();
    expect(await send(id)).toMatchObject({ status: 'sent' });
    const [sent] = transport.sent;
    expect(sent).toMatchObject({ to: email, subject: 'You have $41.20 pending' });
    expect(sent?.html).toContain('Your last series brought in $41.20.');
    expect(sent?.headers['List-Unsubscribe']).toContain(`${ORIGIN}/unsubscribe/one-click?t=`);
    expect(alerts).toEqual([]);
  });

  it('AT-44 A paused streamer gets no agent-initiated message until the pause ends', async () => {
    await pauseCreatorMail(app, creatorId, true, days(-29));
    const during = await waiting();
    expect(await send(during)).toEqual(cancelled('paused'));
    expect(transport.sent).toEqual([]);
    // Nor is one let into the queue. A day later the pause is over.
    const offer = (now: Date) => {
      n += 1;
      return app.begin((tx) =>
        offerNudge(tx, queue, {
          kind: 'nudge',
          creatorId,
          templateId: 'nudge.test',
          idempotencyKey: `nudge:test_${n}`,
          requestId: 'req_nudge',
          now,
        }),
      );
    };
    expect(await offer(NOW)).toEqual({ status: 'blocked', reason: 'paused' });
    const after = days(1);
    const offered = await offer(after);
    expect(offered.status).toBe('queued');
    expect(await send('id' in offered ? offered.id : '', after)).toMatchObject({ status: 'sent' });
    expect(transport.sent).toHaveLength(1);
  });

  it('AT-45 Any streamer action cancels queued nudges', async () => {
    const queuedAt = hours(-2);
    const did = async (act: (at: Date) => postgres.PendingQuery<postgres.Row[]>) => {
      const id = await waiting(queuedAt);
      await act(hours(-1));
      expect(await send(id)).toEqual(cancelled('streamer_action'));
      expect(await row(id)).toEqual({ sent_at: null, cancel_reason: 'streamer_action' });
    };
    // What they did before it was queued is what it is about.
    await db.sql`
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                           started_at, ended_at, evidence)
      VALUES (${creatorId}, 'twitch', '1', ${`before_${n}`}, ${hours(-5)}, ${hours(-3)}, '{}')
    `;
    await did(
      (at) => db.sql`
        INSERT INTO sessions (token_hash, user_id, method, created_at, last_seen_at,
                              idle_expires_at, absolute_expires_at)
        SELECT ${n.toString(16).padStart(64, '0')}, user_id, 'twitch', ${at}, ${at}, ${hours(9)},
               ${hours(9)}
        FROM creators WHERE id = ${creatorId}
      `,
    );
    await db.sql`DELETE FROM sessions`;
    await did(
      (at) => db.sql`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                             started_at, evidence)
        VALUES (${creatorId}, 'twitch', '1', ${`after_${n}`}, ${at}, '{}')
      `,
    );
    await db.sql`DELETE FROM streams WHERE platform_stream_id LIKE 'after%'`;
    await did(
      (at) => db.sql`
        INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id,
                            published_at, evidence)
        VALUES (${creatorId}, 'youtube', 'UC0123456789abcdefghijkl', ${`after_${n}`}, ${at}, '{}')
      `,
    );
    await db.sql`DELETE FROM videos`;
    const last = await waiting(queuedAt);
    expect(await send(last)).toMatchObject({ status: 'sent' });
    // The last kind stays on record: an event of their own.
    await db.sql`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (${creatorId}, 'creator.link_live', ${days(20)}, 'test')
    `;
    expect(await send(await waiting(days(15)), days(20))).toEqual(cancelled('streamer_action'));
    expect(transport.sent).toHaveLength(1);
  });

  it('AT-46 No agent-initiated message is sent while the streamer is live or maybe live, and never two within 14 days', async () => {
    await setLive('twitch', true);
    const id = await waiting();
    expect(await send(id)).toEqual(HELD);
    await setLive('twitch', false);
    // YouTube told us of a new video: they may be live for three hours.
    await setLive('youtube', false, hours(3));
    expect(await send(id, hours(1))).toEqual(HELD);
    expect(await row(id)).toEqual({ sent_at: null, cancel_reason: null });
    expect(transport.sent).toEqual([]);
    expect(await send(id, hours(3))).toMatchObject({ status: 'sent' });

    const tooSoon = await waiting(days(14));
    expect(await send(tooSoon, days(14))).toEqual(cancelled('nudge_gap'));
    const inTime = await waiting(days(15));
    expect(await send(inTime, days(15))).toMatchObject({ status: 'sent' });
    expect(transport.sent).toHaveLength(2);
  });

  it('reaches a channel that is live day and night after a day of waiting', async () => {
    await setLive('twitch', true);
    const id = await waiting();
    expect(await send(id, hours(23.9))).toEqual(HELD);
    expect(await send(id, hours(24))).toMatchObject({ status: 'sent' });
  });

  it('sends none while the agent_nudges switch is off, and service messages still go', async () => {
    const id = await waiting();
    await db.sql`ALTER TABLE runtime_switches DISABLE TRIGGER USER`;
    await db.sql`UPDATE runtime_switches SET is_on = false WHERE name = 'agent_nudges'`;
    expect(await send(id)).toEqual(cancelled('switched_off'));
    n += 1;
    const service = await app.begin((tx) =>
      queueMessage(tx, queue, {
        kind: 'payout_notice',
        recipient: email,
        creatorId,
        templateId: 'service.test',
        idempotencyKey: `payout:test_${n}`,
        requestId: 'req_nudge',
      }),
    );
    // Neither the switch, nor a stream, nor a pause holds what they have to know.
    await setLive('twitch', true);
    await pauseCreatorMail(app, creatorId, true, NOW);
    expect(await send(service.id)).toMatchObject({ status: 'sent' });
    await db.sql`UPDATE runtime_switches SET is_on = true WHERE name = 'agent_nudges'`;
    await db.sql`ALTER TABLE runtime_switches ENABLE TRIGGER USER`;
  });

  it('sends none to a suspended account', async () => {
    const id = await waiting();
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    expect(await send(id)).toEqual(cancelled('account_not_open'));
  });

  it('refuses words that break the rules, tells the founders, and asks for none it will not send', async () => {
    const refused = async (change: Partial<NudgeWords>) => {
      words = { ...WORDS, ...change };
      const outcome = await send(await waiting());
      return outcome.status === 'refused' ? outcome.detail : outcome.status;
    };
    expect(await refused({ subject: 'You have {{pending_total}} from 5 sales' })).toBe(
      'template nudge.test: it breaks the rules for drafts (digit)',
    );
    expect(await refused({ paragraphs: ['{{pending_total}}', 'See evil.example.com'] })).toBe(
      'template nudge.test: it breaks the rules for drafts (link)',
    );
    expect(await refused({ values: { pending_total: '$0.00' } })).toBe(
      'template nudge.test: it does not lead with their money, a fix or an opportunity',
    );
    expect(await refused({ values: {} })).toBe(
      'template nudge.test: no value for {{pending_total}}',
    );
    expect(alerts.map(({ key }) => key)).toEqual(Array(4).fill('message_refused:nudge.test'));
    expect(transport.sent).toEqual([]);

    let asked = 0;
    whileWriting = async () => (asked += 1);
    const id = await waiting();
    await pauseCreatorMail(app, creatorId, true, NOW);
    expect(await send(id)).toEqual(cancelled('paused'));
    expect(asked).toBe(0);
  });

  it('counts one that may have arrived before it was stopped as one they got', async () => {
    const id = await waiting();
    const lost: EmailTransport = {
      send: async () => {
        throw new EmailTransportError('Resend could not be reached', true);
      },
    };
    await expect(send(id, NOW, lost)).rejects.toThrow('Resend could not be reached');
    await db.sql`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (${creatorId}, 'creator.link_live', ${hours(0.5)}, 'test')
    `;
    expect(await send(id, hours(1))).toEqual(cancelled('maybe_sent'));
    expect(await send(await waiting(days(1)), days(1))).toEqual(cancelled('nudge_gap'));
    // It was stopped on purpose: no alarm.
    expect(alerts).toEqual([]);
  });

  it('never sends two when another gets in between (T32)', async () => {
    const id = await waiting();
    whileWriting = async () => db.sql`
      INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, sent_at)
      VALUES (${email}, ${creatorId}, 'nudge', 'nudge.test', ${`nudge:between_${n}`}, ${NOW})
    `;
    expect(await send(id)).toEqual(cancelled('nudge_gap'));
    expect(transport.sent).toEqual([]);
  });
});
