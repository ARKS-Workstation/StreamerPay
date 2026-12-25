import { randomUUID } from 'node:crypto';

import { E3_PER_HOUR } from '@sp/config';
import {
  approveVariant,
  createLeadWave,
  listVariants,
  migrate,
  openPlaytest,
  putOnSale,
  recipientState,
  retireVariant,
  setSwitch,
  tellOfPlaytest,
  unsubscribeAddress,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import { E3_LAUNCH_DRAFT, LAUNCH_CODE_DRAFT, LAUNCH_DRAFT, SIGN_IN_BUTTON } from '@sp/emails';
import {
  createMailer,
  EmailTransportError,
  memoryTransport,
  type MemoryTransport,
} from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { LAUNCH_WAITING_ALERT, runLaunchMail } from './launch-mail';
import { sendQueuedMessage, type SendDeps } from './messages';
import { runSequenceTick, waitingAlertKey } from './sequence';
import { messageTemplates } from './templates';
import { withdrawalText } from './withdrawal-text';

const ORIGIN = 'https://streamerpay.example';
const ASSETS = 'https://assets.streamerpay.example';
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const senders = {
  transactional: 'StreamerPay <hello@mail.streamerpay.example>',
  lead: 'Alex at StreamerPay <alex@news.streamerpay.example>',
};
const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const templates = messageTemplates({
  assetsOrigin: ASSETS,
  withdrawal: withdrawalText({ ...company, contactEmail: 'hello@streamerpay.example' }),
});
const START = new Date('2027-03-01T09:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STEPS = ['e3_launch', 'e3_playtest', 'launch', 'launch_code', 'playtest_invite'];

/**
 * The emails of a launch (plan 9.5, 11.2 E3, 15 Launch gate), end to end on a real database as the
 * app's role: a founder puts a game on sale, the worker's two jobs queue what is due, and the send job
 * sends it with the real templates through the in-memory transport. The test moves the clock.
 */
describe('the emails of a launch', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let founderId = '';
  /** The wordings that the migration brought, before a founder approved them here. */
  let seeded: readonly unknown[] = [];
  let transport: MemoryTransport;
  let losingAnswers = false;
  let alerts: Alert[];
  let cleared: string[];
  let now = START;
  const jobs: string[] = [];
  const queue: TransactionalQueue = {
    send: async (_name, envelope) => {
      jobs.push((envelope.payload as { messageId: string }).messageId);
      return 'job';
    },
  };
  const alerter: Alerter = {
    raise: async (alert) => {
      alerts.push(alert);
      return { opened: true, notified: true } as never;
    },
    clear: async (key) => {
      cleared.push(key);
      return false;
    },
    open: async () => [],
  };
  const deps = (): SendDeps => ({
    sql: app,
    mailer: createMailer({
      transport: {
        send: async (message) => {
          const result = await transport.send(message);
          if (losingAnswers) throw new EmailTransportError('Resend could not be reached', true);
          return result;
        },
      },
      ...{ senders, company },
      recipient: (email) => recipientState(app, email, now),
    }),
    ...{ templates, company, sealing, alerter },
    ...{ origin: ORIGIN, ourHosts: ['streamerpay.example'], clock: () => now },
  });
  const job = () => ({ sql: app, queue, alerter, clock: () => now });
  const look = (batch?: number) => runLaunchMail({ ...job(), ...(batch ? { batch } : {}) }, 'test');
  /** Runs the send jobs that wait; those that a lost answer leaves behind stay. */
  const send = async () => {
    const outcomes: string[] = [];
    for (const id of jobs.splice(0)) {
      try {
        const outcome = await sendQueuedMessage(deps(), id);
        outcomes.push('reason' in outcome ? outcome.reason : outcome.status);
      } catch {
        outcomes.push('lost');
        jobs.push(id);
      }
    }
    return outcomes;
  };
  const minute = async () => {
    await look();
    return send();
  };
  /** As if the send jobs that wait had all gone through. */
  const allSent = async () => {
    jobs.length = 0;
    await db.sql`UPDATE messages SET sent_at = ${now} WHERE sent_at IS NULL AND cancelled_at IS NULL`;
  };
  const by = () => ({ founderId, reason: 'It is ready', now });
  const PRICE = { horror: 2999n, cozy: 999n, szr: 1299n } as const;
  const launch = (mailHours = 24, game: keyof typeof PRICE = 'horror') =>
    putOnSale(app, { game, mailHours, priceCents: PRICE[game] }, by());
  const last = () => transport.sent.at(-1);
  const to = (email: string) => transport.sent.filter((mail) => mail.to === email);

  let people = 0;
  /** People on the game's list, whom `codeId` brought. */
  const listed = async (count = 1, codeId: string | null = null) => {
    const rows = await db.sql<{ id: string; email: string }[]>`
      INSERT INTO notify_signups (game_id, email, email_normalized, creator_code_id,
        confirm_token_hash, confirmed_at, consent_version)
      SELECT g.id, address, address, ${codeId}, md5(address) || md5(address || g.slug),
             ${new Date(START.getTime() - HOUR)}, 1
      FROM games g, generate_series(1, ${count}) i,
           LATERAL (SELECT 'viewer' || ${(people += count)}::int - i || '@example.test') a (address)
      WHERE g.slug = 'horror'
      RETURNING id, email
    `;
    return rows.map((row) => ({ ...row }));
  };
  const streamer = async () => {
    const made = await seedStreamer(db.sql, `s${randomUUID().slice(0, 8)}`);
    const [code] = await db.sql<{ id: string }[]>`
      SELECT id FROM creator_codes WHERE creator_id = ${made.creatorId}
    `;
    return { ...made, codeId: code?.id ?? '' };
  };
  /** Leads whose E1 and E2 went days ago. */
  const leads = async (count: number) => {
    const added = await db.sql<{ id: string; email: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, form_date)
      SELECT address, address, ${randomUUID()}, true, '2026-11-12'
      FROM generate_series(1, ${count}) i,
           LATERAL (SELECT 'lead' || i || '.' || gen_random_uuid() || '@example.test') a (address)
      RETURNING id, email
    `;
    const wave = await app.begin((tx) =>
      createLeadWave(tx, {
        ...{ startsAt: new Date(now.getTime() - 20 * 24 * HOUR), createdBy: null, now },
        leadIds: added.map(({ id }) => id),
      }),
    );
    for (const [step, ago] of [
      [1, 20],
      [2, 10],
    ] as const) {
      await db.sql`
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                              sent_at)
        SELECT email, id, 'sequence', ${step}, ${`lead.e${step}`}, ${`had:${step}:`} || id,
               ${new Date(now.getTime() - ago * 24 * HOUR)}
        FROM leads WHERE wave_id = ${wave.id}
      `;
    }
    await db.sql`UPDATE leads SET status = 'in_sequence' WHERE wave_id = ${wave.id}`;
    return added.map((row) => ({ ...row }));
  };
  const approve = async (step: string) => {
    const draft = (await listVariants(db.sql)).find(
      (variant) => variant.step === step && variant.status === 'draft',
    );
    if (!draft) throw new Error(`no draft of ${step}`);
    await approveVariant(db.sql, draft.id, draft, { ...by(), signature: 'Alex' });
    return draft.id;
  };
  const switchWaves = (on: boolean) => setSwitch(db.sql, 'lead_waves', on, by());

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      ...{ prepare: false, max: 4, onnotice: () => undefined },
      connection: { options: '-c role=sp_app' },
    });
    const [founder] = await db.sql<{ user_id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES ('alex@example.test', 'alex@example.test')
        RETURNING id
      ) INSERT INTO founders (user_id) SELECT id FROM person RETURNING user_id
    `;
    founderId = founder?.user_id ?? '';
    seeded = await db.sql`
      SELECT step, status, signature, subject_template AS subject, preheader_template AS preheader,
             body_template AS body
      FROM message_variants WHERE step IN ('e3_launch', 'launch', 'launch_code') ORDER BY step
    `;
    for (const step of ['e1', 'e2', ...STEPS]) await approve(step);
    for (const channel of ['stable', 'playtest']) {
      await db.sql`
        INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                              min_supported, size_bytes, sha256, object_key, manifest, signature,
                              key_id)
        SELECT id, 'windows', ${channel}, '1.0.0', 1, false, '1.0.0', 1000, ${'ab'.repeat(32)},
               'builds/' || slug || ${channel}::text || '.zip',
               '{"expires_at":"2099-01-01T00:00:00Z"}', 's', 'release-test'
        FROM games
      `;
    }
    await db.sql`UPDATE releases SET hash_verified_at = now()`;
    await db.sql`UPDATE releases SET published_at = now()`;
    await db.sql`UPDATE games SET platforms = '{windows}'`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));
  // A game goes on sale once, and the clock goes back for each of these.
  beforeEach(async () => {
    now = START;
    transport = memoryTransport();
    losingAnswers = false;
    [alerts, cleared] = [[], []];
    jobs.length = 0;
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM launch_mails`;
      await tx`DELETE FROM playtest_mails`;
      await tx`DELETE FROM messages`;
      await tx`DELETE FROM notify_signups`;
      await tx`UPDATE leads SET status = 'not_a_streamer'`;
      await tx`
        UPDATE games SET status = 'announced', launched_at = NULL, launch_mail_hours = NULL,
          notify_closed_at = NULL, playtest_ends_at = NULL, playtest_told_at = NULL
      `;
      await tx`UPDATE runtime_switches SET is_on = true WHERE name = 'lead_waves'`;
    });
  });

  it('has drafts for its words, as they are written in @sp/emails', () => {
    expect(seeded).toEqual(
      [E3_LAUNCH_DRAFT, LAUNCH_DRAFT, LAUNCH_CODE_DRAFT].map((draft) => ({
        ...draft,
        ...{ status: 'draft', signature: null },
      })),
    );
  });

  it('go to everybody on the list, once, with the code of the streamer who brought them', async () => {
    const maya = await streamer();
    const [viaMaya] = await listed(1, maya.codeId);
    expect(await minute()).toEqual([]);
    await db.sql`
      INSERT INTO game_media (game_id, kind, file, alt)
      SELECT id, 'key_art', 'games/horror/key-art.jpg', 'A hall with one lamp' FROM games
      WHERE slug = 'horror' ON CONFLICT DO NOTHING
    `;
    await launch();
    expect(await minute()).toEqual(['sent']);
    const mail = last();
    expect(mail).toMatchObject({
      ...{ from: senders.lead, to: viaMaya?.email, subject: 'Horror game is out' },
      text: expect.stringContaining(`Code ${maya.code} takes 10% off the price.`) as string,
    });
    expect(mail?.text).toContain('earns a commission when you buy with it');
    // Its one button is the streamer's link, and there is a way out.
    expect(mail?.html.match(/<a[^>]+class="sp-button"/g)).toHaveLength(1);
    expect(mail?.html).toContain(`href="${ORIGIN}/games/horror?code=${maya.code}"`);
    expect(mail?.html).toContain(`Get it with code ${maya.code}`);
    expect(mail?.headers['List-Unsubscribe']).toContain(`${ORIGIN}/unsubscribe/one-click?t=`);
    const art = encodeURIComponent(`${ASSETS}/games/horror/key-art.jpg`);
    expect(mail?.html).toContain(`src="${ORIGIN}/_next/image?url=${art}&amp;w=1200&amp;q=75"`);
    for (let again = 0; again < 3; again += 1) {
      now = new Date(now.getTime() + HOUR);
      expect(await minute()).toEqual([]);
    }

    // Somebody whom no streamer brought.
    const [alone] = await listed();
    expect(await minute()).toEqual(['sent']);
    expect(last()?.to).toBe(alone?.email);
    expect(last()?.html).toContain(`href="${ORIGIN}/games/horror"`);
    expect(last()?.text).toContain('If you have a streamer’s code');
    expect(cleared).toContain(LAUNCH_WAITING_ALERT);
  });

  it('are spread over the hours that the founder chose, and stop with the switch', async () => {
    await listed(700);
    await launch(6);
    /** What a run queues, all of which goes out. */
    const goes = async () => {
      const { queued } = await look();
      await allSent();
      return queued;
    };
    // 700 over six hours are 117 an hour, a hundred of them in a run at most.
    expect(await goes()).toBe(100);
    now = new Date(now.getTime() + MINUTE);
    expect(await goes()).toBe(17);
    now = new Date(now.getTime() + MINUTE);
    expect(await goes()).toBe(0);

    await switchWaves(false);
    now = new Date(START.getTime() + 2 * HOUR);
    expect(await look()).toEqual({ paused: true, queued: 0, waiting: 0 });
    await switchWaves(true);
    let sent = 117;
    let hour = 2;
    for (; sent < 700; hour += 1) {
      for (const after of [0, MINUTE]) {
        now = new Date(START.getTime() + hour * HOUR + 2 * MINUTE + after);
        sent += await goes();
      }
      expect(hour).toBeLessThan(9);
    }
    // Five more hours for the rest, and each address once.
    expect(hour).toBe(7);
    const [told] = await db.sql`
      SELECT count(*)::int AS emails, count(DISTINCT recipient)::int AS people FROM messages
      WHERE template_id = 'launch' AND sent_at IS NOT NULL
    `;
    expect(told).toEqual({ emails: 700, people: 700 });
  });

  it('stop with the switch although they wait already, and go once it is back on', async () => {
    const [one, other] = await listed(2);
    await launch();
    expect((await look()).queued).toBe(2);
    await switchWaves(false);
    expect(await send()).toEqual(['paused', 'paused']);
    expect(transport.sent).toEqual([]);
    await switchWaves(true);
    now = new Date(now.getTime() + 2 * HOUR);
    expect(await minute()).toEqual(['sent', 'sent']);
    for (const who of [one, other]) expect(to(who?.email ?? '')).toHaveLength(1);
    expect((await look()).queued).toBe(0);
  });

  it('do not go to whoever left the list or got the game while theirs waited', async () => {
    const [left, bought, stays] = await listed(3);
    await launch();
    await look();
    await unsubscribeAddress(app, left?.email ?? '', { source: 'one_click', now });
    await db.sql`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${bought?.email ?? ''}, ${bought?.email ?? ''})
        RETURNING id
      ) INSERT INTO entitlements (user_id, game_id, kind)
      SELECT person.id, g.id, 'review' FROM person, games g WHERE g.slug = 'horror'
    `;
    expect((await send()).sort()).toEqual(['overtaken', 'sent', 'unsubscribed']);
    expect(transport.sent.map(({ to: address }) => address)).toEqual([stays?.email]);
    // Neither is asked for again.
    expect((await look()).queued).toBe(0);
  });

  it('say nothing of a code that has stopped meanwhile: another one goes instead', async () => {
    const sam = await streamer();
    const [viaSam] = await listed(1, sam.codeId);
    await launch();
    await look();
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${sam.creatorId}`;
    expect(await send()).toEqual(['overtaken']);
    expect(await minute()).toEqual(['sent']);
    expect(to(viaSam?.email ?? '')).toHaveLength(1);
    expect(last()?.text).not.toContain(sam.code);
    expect(last()?.html).not.toContain('code=');
  });

  it('go once although the answer of our email provider is lost', async () => {
    const [one] = await listed();
    await launch();
    await look();
    losingAnswers = true;
    expect(await send()).toEqual(['lost']);
    losingAnswers = false;
    expect((await look()).queued).toBe(0);
    expect(await send()).toEqual(['sent']);
    expect(new Set(to(one?.email ?? '').map(({ idempotencyKey }) => idempotencyKey)).size).toBe(1);
  });

  it('wait, and the founders hear of it, while a wording has not been approved', async () => {
    const maya = await streamer();
    const [viaMaya] = await listed(1, maya.codeId);
    const [alone] = await listed();
    const approved = (await listVariants(db.sql)).find(
      ({ step, status }) => step === 'launch_code' && status === 'approved',
    );
    await retireVariant(db.sql, approved?.id ?? '', by());
    await launch();
    try {
      // Whoever came by themselves need not wait for it.
      expect(await look()).toEqual({ paused: false, queued: 1, waiting: 1 });
      await send();
      expect(last()?.to).toBe(alone?.email);
      expect(alerts.map(({ key }) => key)).toEqual([LAUNCH_WAITING_ALERT]);
      expect(alerts[0]?.detail).toMatchObject({ people: 1 });
    } finally {
      await db.sql`
        INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
        SELECT step, slot, subject_template, preheader_template, body_template FROM message_variants
        WHERE id = ${approved?.id ?? ''}
      `;
      await approve('launch_code');
    }
    expect(await minute()).toEqual(['sent']);
    expect(last()?.to).toBe(viaMaya?.email);
  });

  describe('E3 at a launch (11.2, T31)', () => {
    const tick = () => runSequenceTick(job(), 'test');

    it('goes to leads who had E1 and E2, a hundred an hour, once for good', async () => {
      const all = await leads(E3_PER_HOUR + 20);
      await tick();
      expect(jobs).toEqual([]);
      await launch();
      const e3 = async () => (await tick()).queued.filter(({ step }) => step === 3).length;
      expect(await e3()).toBe(E3_PER_HOUR);
      jobs.splice(1);
      expect(await send()).toEqual(['sent']);
      await allSent();
      now = new Date(now.getTime() + MINUTE);
      expect(await e3()).toBe(0);
      const mail = last();
      expect(mail?.subject).toBe('Horror game is out');
      expect(mail?.text).toContain('Viewers who buy it with a streamer’s code pay 10% less');
      expect(mail?.text).toContain('30% of each sale after sales tax and card fees');
      expect(mail?.text).toContain('This is our last email unless you sign in or write back.');
      expect(mail?.html).toContain(SIGN_IN_BUTTON);
      expect(mail?.html).toContain(`${ORIGIN}/join?t=`);

      // Another game goes on sale: whoever had theirs gets no fourth email. The hour is by the
      // database's own clock.
      now = new Date(START.getTime() + 2 * HOUR);
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE messages SET created_at = ${new Date(Date.now() - HOUR)} WHERE template_id = 'lead.e3'
        `;
      });
      await launch(24, 'cozy');
      expect(await e3()).toBe(20);
      jobs.splice(1);
      await send();
      expect(last()?.subject).toBe('Cozy platformer is out');
      const [told] = await db.sql`
        SELECT count(*)::int AS emails, count(DISTINCT lead_id)::int AS people FROM messages
        WHERE template_id = 'lead.e3'
      `;
      expect(told).toEqual({ emails: all.length, people: all.length });
      expect(cleared).toContain(waitingAlertKey(3));
    });

    it('takes the place of one about a playtest that the launch has ended', async () => {
      const [lead] = await leads(1);
      await openPlaytest(
        app,
        { game: 'horror', endsAt: new Date(now.getTime() + 20 * 24 * HOUR) },
        by(),
      );
      await tellOfPlaytest(app, 'horror', by());
      await tick();
      expect(jobs).toHaveLength(1);
      await launch();
      // It was not sent yet, so it is put back, and says what is so now.
      expect(await send()).toEqual(['paused']);
      await tick();
      expect(await send()).toEqual(['sent']);
      expect(to(lead?.email ?? '').map(({ subject }) => subject)).toEqual(['Horror game is out']);
    });
  });
});
