import { randomUUID } from 'node:crypto';

import { E3_PER_HOUR } from '@sp/config';
import {
  approveVariant,
  createLeadWave,
  endPlaytest,
  listVariants,
  migrate,
  openPlaytest,
  pauseCreatorMail,
  recipientState,
  recordLeadEngaged,
  retireVariant,
  saveEmailPreferences,
  setSwitch,
  setWavePaused,
  syncFreeCopies,
  tellOfPlaytest,
  unsubscribeAddress,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import { E3_PLAYTEST_DRAFT, PLAYTEST_INVITE_DRAFT, SIGN_IN_BUTTON } from '@sp/emails';
import {
  createMailer,
  EmailTransportError,
  memoryTransport,
  type MemoryTransport,
} from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { sendQueuedMessage, type SendDeps } from './messages';
import { PLAYTEST_WAITING_ALERT, runPlaytestMail } from './playtest-mail';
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
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Telling people of a playtest (plan 11.2 E3, T31, T36), end to end on a real database as the app's
 * role: a founder says so, the worker's two jobs queue what is due, and the send job sends it with
 * the real templates through the in-memory transport. The test moves the clock.
 */
describe('telling people of a playtest', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let founderId = '';
  /** The wordings that the migration brought, before a founder approved them here. */
  let seeded: readonly unknown[] = [];
  let transport: MemoryTransport;
  let losingAnswers = false;
  let alerts: Alert[];
  let cleared: string[];
  let now = new Date('2027-03-01T09:00:00Z');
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
  /** The jobs that queue what is due, as they run every minute. */
  const look = async (batch?: number) => ({
    creators: await runPlaytestMail({ ...job(), ...(batch ? { batch } : {}) }, 'test'),
    leads: await runSequenceTick(job(), 'test'),
  });
  /** Runs the send jobs that wait; those that a held or failed email leaves behind stay. */
  const send = async () => {
    const outcomes: string[] = [];
    for (const id of jobs.splice(0)) {
      try {
        const outcome = await sendQueuedMessage(deps(), id);
        outcomes.push('reason' in outcome ? outcome.reason : outcome.status);
        if (outcome.status === 'held') jobs.push(id);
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
  const by = () => ({ founderId, reason: 'The build is ready', now });
  const inDays = (count: number) => new Date(now.getTime() + count * DAY);
  const open = (days: number, game = 'horror') =>
    openPlaytest(app, { game, endsAt: inDays(days) }, by());
  const tell = (game = 'horror') => tellOfPlaytest(app, game, by());
  const subjects = (email: string) =>
    transport.sent.filter(({ to }) => to === email).map(({ subject }) => subject);
  const last = () => transport.sent.at(-1);

  let n = 0;
  async function creator() {
    n += 1;
    const email = `kai${n}@example.test`;
    const [row] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
      ), agreed AS (
        INSERT INTO terms_acceptances (user_id, document, version)
        SELECT id, 'creator', '1.0' FROM person
      )
      INSERT INTO creators (user_id, handle, tier) SELECT id, ${`kai_${n}`}, 'full' FROM person
      RETURNING id
    `;
    const id = row?.id ?? '';
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
      VALUES (${id}, 'twitch', ${`channel_${n}`}, 'oauth')
    `;
    return { id, email };
  }
  /** Leads in a wave of their own, whose E1 and E2 went as many days ago; null for not yet. */
  async function leads(count: number, e1: number | null, e2: number | null) {
    const added = await db.sql<{ id: string; email: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, form_date)
      SELECT address, address, ${randomUUID()}, true, '2026-11-12'
      FROM generate_series(1, ${count}) i,
           LATERAL (SELECT 'lead' || i || '.' || gen_random_uuid() || '@example.test') a (address)
      RETURNING id, email
    `;
    const wave = await app.begin((tx) =>
      createLeadWave(tx, {
        ...{ startsAt: inDays(-(e1 ?? -60)), leadIds: added.map(({ id }) => id) },
        ...{ createdBy: null, now },
      }),
    );
    for (const [step, ago] of [
      [1, e1],
      [2, e2],
    ] as const) {
      if (ago === null) continue;
      await db.sql`
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                              sent_at)
        SELECT email, id, 'sequence', ${step}, ${`lead.e${step}`}, ${`had:${step}:`} || id,
               ${inDays(-ago)}
        FROM leads WHERE wave_id = ${wave.id}
      `;
      await db.sql`UPDATE leads SET status = 'in_sequence' WHERE wave_id = ${wave.id}`;
    }
    return { waveId: wave.id, all: added, one: added[0] ?? { id: '', email: '' } };
  }
  const stepsOf = async (leadId: string) =>
    (
      await db.sql<{ step: number; reason: string | null }[]>`
        SELECT sequence_step AS step, cancel_reason AS reason FROM messages
        WHERE lead_id = ${leadId} ORDER BY sequence_step, created_at, id
      `
    ).map(({ step, reason }) => (reason ? `${step} ${reason}` : step));
  const approve = async (step: string) => {
    const draft = (await listVariants(db.sql)).find(
      (variant) => variant.step === step && variant.status === 'draft',
    );
    if (!draft) throw new Error(`no draft of ${step}`);
    await approveVariant(db.sql, draft.id, draft, { ...by(), signature: 'Alex' });
    return draft.id;
  };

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
      FROM message_variants WHERE step IN ('e3_playtest', 'playtest_invite') ORDER BY step
    `;
    for (const step of ['e1', 'e2', 'e3_playtest', 'playtest_invite']) await approve(step);
    // Each game has a build that the players of its playtest channel get.
    await db.sql`
      INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                            min_supported, size_bytes, sha256, object_key, manifest, signature,
                            key_id)
      SELECT id, 'windows', 'playtest', '0.1.0', 1, false, '0.1.0', 1000, ${'ab'.repeat(32)},
             'builds/' || slug || '.zip', '{"expires_at":"2099-01-01T00:00:00Z"}', 's', 'release-test' FROM games
    `;
    await db.sql`UPDATE releases SET hash_verified_at = now()`;
    await db.sql`UPDATE releases SET published_at = now()`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));
  beforeEach(async () => {
    now = new Date('2027-03-01T09:00:00Z');
    transport = memoryTransport();
    losingAnswers = false;
    [alerts, cleared] = [[], []];
    jobs.length = 0;
    // The clock goes back for each of these, so what the others sent is gone.
    await db.sql`DELETE FROM messages`;
    await db.sql`UPDATE creators SET status = 'closed'`;
    await db.sql`UPDATE leads SET status = 'not_a_streamer'`;
    await db.sql`
      UPDATE games SET status = 'announced', playtest_ends_at = NULL, playtest_told_at = NULL
    `;
    await syncFreeCopies(app, now);
  });

  it('has drafts for its words, as they are written in @sp/emails', () => {
    expect(seeded).toEqual(
      [E3_PLAYTEST_DRAFT, PLAYTEST_INVITE_DRAFT].map((draft) => ({
        ...draft,
        ...{ status: 'draft', signature: null },
      })),
    );
  });

  describe('creators who have a copy', () => {
    it('get an invitation that names the end, once, however often the worker looks', async () => {
      const { email } = await creator();
      await open(20);
      expect(await minute()).toEqual([]);
      await tell();
      expect(await minute()).toEqual(['sent']);
      expect(last()).toMatchObject({
        ...{ from: senders.lead, to: email, subject: 'The Horror game playtest is open' },
        text: expect.stringContaining('It works until March 21 at 09:00 UTC') as string,
      });
      // Its one button leads to the library, and there is a way out.
      expect(last()?.html.match(/<a[^>]+class="sp-button"/g)).toHaveLength(1);
      expect(last()?.html).toContain(`href="${ORIGIN}/library"`);
      expect(last()?.headers['List-Unsubscribe']).toContain(`${ORIGIN}/unsubscribe/one-click?t=`);
      expect(last()?.html).not.toContain('<img');
      expect(await minute()).toEqual([]);

      // Whoever gets a copy later hears of it too, with the game's art now that there is some.
      await db.sql`
        INSERT INTO game_media (game_id, kind, file, alt)
        SELECT id, 'key_art', 'games/horror/key-art.jpg', 'A hall with one lamp' FROM games
        WHERE slug = 'horror'
      `;
      const later = await creator();
      await syncFreeCopies(app, now);
      expect(await minute()).toEqual(['sent']);
      expect(last()?.to).toBe(later.email);
      const art = encodeURIComponent(`${ASSETS}/games/horror/key-art.jpg`);
      expect(last()?.html).toContain(`src="${ORIGIN}/_next/image?url=${art}&amp;w=1200&amp;q=75"`);
      expect(last()?.html).toContain('alt="A hall with one lamp"');
    });

    it('hear of a new end when it moves, and that it is over when it ends sooner', async () => {
      const { email } = await creator();
      await open(20);
      await tell();
      await minute();
      await open(27);
      expect(await minute()).toEqual(['sent']);
      expect(last()?.subject).toBe('The Horror game playtest now ends March 28 at 09:00 UTC');
      expect(last()?.text).toContain('not until March 21 at 09:00 UTC');
      now = inDays(3);
      await endPlaytest(app, 'horror', by());
      expect(await minute()).toEqual(['sent']);
      expect(last()?.subject).toBe('The Horror game playtest is over');
      expect(last()?.text).toContain('The playtest ended March 4 at 09:00 UTC, sooner than we');
      expect(subjects(email)).toHaveLength(3);
      expect(await minute()).toEqual([]);
    });

    it('are left alone while they are live, for a day at most', async () => {
      const { id } = await creator();
      const live = (on: boolean) => db.sql`
        INSERT INTO live_status (creator_id, platform, is_live, since)
        VALUES (${id}, 'twitch', ${on}, ${now})
        ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = excluded.is_live
      `;
      await open(20);
      await tell();
      await live(true);
      expect(await minute()).toEqual(['held']);
      expect(await minute()).toEqual(['held']);
      await live(false);
      expect(await minute()).toEqual(['sent']);

      await live(true);
      await open(27);
      expect(await minute()).toEqual(['held']);
      now = new Date(now.getTime() + DAY + HOUR);
      expect(await send()).toEqual(['sent']);
    });

    it('who want no news get none: a switch off, an unsubscribe, a pause until it is over', async () => {
      const [off, stopped, paused] = [await creator(), await creator(), await creator()];
      await saveEmailPreferences(app, off.email, { lead_mail: false }, now);
      await unsubscribeAddress(app, stopped.email, { source: 'test', now });
      await pauseCreatorMail(app, paused.id, true, now);
      await open(40);
      await tell();
      expect((await minute()).sort()).toEqual(['opted_out', 'paused', 'unsubscribed']);
      expect(await minute()).toEqual([]);
      now = inDays(30);
      expect(await minute()).toEqual(['sent']);
      expect(last()?.to).toBe(paused.email);
      expect(transport.sent).toHaveLength(1);
    });

    it('hear the end as it is when their email goes, not as it was when it was queued', async () => {
      await creator();
      await open(20);
      await tell();
      await look();
      await open(27);
      expect(await send()).toEqual(['overtaken']);
      expect(await minute()).toEqual(['sent']);
      expect(last()?.subject).toBe('The Horror game playtest is open');
      expect(last()?.text).toContain('until March 28 at 09:00 UTC');
    });

    it('get a correction of an email that may have reached them', async () => {
      await creator();
      await open(20);
      await tell();
      losingAnswers = true;
      expect(await minute()).toEqual(['lost']);
      losingAnswers = false;
      await open(27);
      expect(await send()).toEqual(['maybe_sent']);
      expect(await minute()).toEqual(['sent']);
      expect(last()?.subject).toBe('The Horror game playtest now ends March 28 at 09:00 UTC');
    });

    it('wait for approved words, and the founders hear of it', async () => {
      const { id: wording } = (await listVariants(db.sql)).find(
        ({ step, status }) => step === 'playtest_invite' && status === 'approved',
      ) ?? { id: '' };
      await creator();
      await open(20);
      await tell();
      await retireVariant(db.sql, wording, by());
      expect(await minute()).toEqual([]);
      expect(alerts).toMatchObject([{ key: PLAYTEST_WAITING_ALERT, detail: { creators: 1 } }]);
      // One with a slot that an invitation cannot fill is none.
      const insert = (subject: string, slot: number) => db.sql`
        INSERT INTO message_variants (step, slot, subject_template, preheader_template,
                                      body_template, signature, status, approved_by, approved_at)
        VALUES ('playtest_invite', ${slot}, ${subject}, 'Ready.', 'It ends {{playtest_end}}.', 'Alex',
                'approved', ${founderId}, ${now})
      `;
      await insert('{{form_date}} and {{game}}', 2);
      expect(await minute()).toEqual([]);
      cleared = [];
      await insert('Play {{game}} now', 3);
      expect(await minute()).toEqual(['sent']);
      expect(last()?.subject).toBe('Play Horror game now');
      expect(cleared).toContain(PLAYTEST_WAITING_ALERT);
    });

    it('get nothing that breaks the rules for drafts: it is refused, and the founders hear', async () => {
      await creator();
      await db.sql`UPDATE games SET title = 'evil.example' WHERE slug = 'szr'`;
      await open(20, 'szr');
      await tell('szr');
      expect(await minute()).toEqual(['refused']);
      expect(alerts).toMatchObject([{ key: 'message_refused:playtest.invite' }]);
      // The next look waits, so that a fault costs one email.
      expect(await minute()).toEqual([]);
      await db.sql`UPDATE games SET title = 'SZR racing' WHERE slug = 'szr'`;
      now = new Date(now.getTime() + 15 * 60_000);
      expect(await minute()).toEqual(['sent']);
    });

    it('get theirs in batches, and none while the switch for lead waves is off', async () => {
      const people = [await creator(), await creator(), await creator()];
      await open(20);
      await tell();
      const by_ = { founderId, reason: 'Hold on', now };
      await setSwitch(db.sql, 'lead_waves', false, by_);
      expect(await minute()).toEqual([]);
      await setSwitch(db.sql, 'lead_waves', true, by_);
      expect((await look(2)).creators.queued).toEqual({ over: 0, moved: 0, invite: 2 });
      // Two are on their way, so there is no room for the third.
      expect((await look(2)).creators.queued.invite).toBe(0);
      expect(await send()).toEqual(['sent', 'sent']);
      expect((await look(2)).creators.queued.invite).toBe(1);
      await send();
      expect(transport.sent.map(({ to }) => to).sort()).toEqual(
        people.map(({ email }) => email).sort(),
      );
    });

    it('get none that waits already once that switch is off, and all of them when it is on', async () => {
      const [live, other] = [await creator(), await creator()];
      await db.sql`
        INSERT INTO live_status (creator_id, platform, is_live, since)
        VALUES (${live.id}, 'twitch', true, ${now})
      `;
      await open(20);
      await tell();
      // One would be held while they stream, and one is on its way when a founder stops them all.
      expect((await look()).creators.queued.invite).toBe(2);
      const by_ = { founderId, reason: 'Complaints', now };
      await setSwitch(db.sql, 'lead_waves', false, by_);
      expect(await send()).toEqual(['paused', 'paused']);
      now = new Date(now.getTime() + 3 * HOUR);
      expect(await minute()).toEqual([]);
      expect(transport.sent).toEqual([]);
      await db.sql`UPDATE live_status SET is_live = false WHERE creator_id = ${live.id}`;
      await setSwitch(db.sql, 'lead_waves', true, by_);
      expect(await minute()).toEqual(['sent', 'sent']);
      expect(transport.sent.map(({ to }) => to).sort()).toEqual([live.email, other.email].sort());
    });

    it('get one that may have reached them again under its own key, once the switch is back on', async () => {
      await creator();
      await open(20);
      await tell();
      losingAnswers = true;
      expect(await minute()).toEqual(['lost']);
      losingAnswers = false;
      const by_ = { founderId, reason: 'Complaints', now };
      await setSwitch(db.sql, 'lead_waves', false, by_);
      expect(await send()).toEqual(['held']);
      await setSwitch(db.sql, 'lead_waves', true, by_);
      expect(await send()).toEqual(['sent']);
      expect(await minute()).toEqual([]);
    });
  });

  describe('leads who are still in the sequence', () => {
    it('who had E1 and E2 get E3 as a Note, with the one sign-in button', async () => {
      const { one } = await leads(1, 30, 26);
      await open(20);
      expect(await minute()).toEqual([]);
      await tell();
      expect(await minute()).toEqual(['sent']);
      expect(last()).toMatchObject({
        ...{ from: senders.lead, to: one.email, subject: 'Play Horror game before it’s out' },
        text: expect.stringContaining('Horror game is in playtest.') as string,
      });
      expect(last()?.html.match(/<a[^>]+class="sp-button"/g)).toHaveLength(1);
      expect(last()?.html).toMatch(/href="https:\/\/streamerpay\.example\/join\?t=[^"]+"/);
      expect(last()?.text).toContain(SIGN_IN_BUTTON);
      expect(last()?.text).toContain('Alex');
      expect(await stepsOf(one.id)).toEqual([1, 2, 3]);
    });

    it('never get a fourth email, whatever playtests follow (T31)', async () => {
      const { one } = await leads(1, null, null);
      await db.sql`UPDATE lead_waves SET starts_at = ${now} WHERE id = (
        SELECT wave_id FROM leads WHERE id = ${one.id})`;
      const seen: string[] = [];
      for (const game of ['horror', 'cozy', 'szr']) {
        await open(28, game);
        await tell(game);
        for (let look = 0; look < 10; look += 1) {
          now = inDays(3);
          await syncFreeCopies(app, now);
          await minute();
          seen.push(...subjects(one.email).slice(seen.length));
        }
      }
      expect(seen).toEqual([
        'About the revenue from your streams',
        'Start your launch list now',
        'Play Horror game before it’s out',
      ]);
      expect(await stepsOf(one.id)).toEqual([1, 2, 3]);
      await expect(
        app`
          INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id,
                                idempotency_key)
          VALUES (${one.email}, ${one.id}, 'sequence', 3, 'lead.e3', ${`again:${one.id}`})
        `,
      ).rejects.toThrow(/messages_lead_id_sequence_step_key/);
    });

    it('get it after E2, four days at the least, and E2 on its own day', async () => {
      const [first, second] = [await leads(1, 2, null), await leads(1, 10, 3)];
      await open(28);
      await tell();
      expect(await minute()).toEqual([]);
      now = inDays(1);
      expect(await minute()).toEqual(['sent']);
      expect(last()?.to).toBe(second.one.email);
      now = inDays(1);
      expect(await minute()).toEqual(['sent']);
      expect(await stepsOf(first.one.id)).toEqual([1, 2]);
      now = inDays(4);
      expect(await minute()).toEqual(['sent']);
      expect(await stepsOf(first.one.id)).toEqual([1, 2, 3]);
    });

    it('get none once their sequence has stopped, or while something holds it', async () => {
      const [engaged, joined, unsubscribed, held] = [
        ...[await leads(1, 30, 26), await leads(1, 30, 26), await leads(1, 30, 26)],
        await leads(1, 30, 26),
      ];
      await recordLeadEngaged(app, {
        ...{ leadId: engaged?.one.id ?? '', source: 'reply_classifier', now },
      });
      await db.sql`
        WITH person AS (
          INSERT INTO users (email, email_normalized)
          SELECT email, email_normalized FROM leads WHERE id = ${joined?.one.id ?? ''} RETURNING id
        ) INSERT INTO creators (user_id, handle) SELECT id, ${`joined_${(n += 1)}`} FROM person
      `;
      await unsubscribeAddress(app, unsubscribed?.one.email ?? '', { source: 'test', now });
      const pause = (paused: boolean) => setWavePaused(app, held?.waveId ?? '', paused, by());
      await open(20);
      await tell();
      await pause(true);
      expect(await minute()).toEqual([]);
      // It was on its way as the wave paused: it is put back, and goes once the wave runs.
      await pause(false);
      await look();
      await pause(true);
      expect(await send()).toEqual(['paused']);
      await pause(false);
      expect(await minute()).toEqual(['sent']);
      expect(transport.sent.map(({ to }) => to)).toEqual([held?.one.email]);
      expect(await stepsOf(held?.one.id ?? '')).toEqual([1, 2, '3 paused', 3]);
    });

    it('get none once one of their wave marked E2 as spam, until a founder resumes it (P21)', async () => {
      const { waveId, all } = await leads(10, 30, 26);
      /** Marks the E2 of one of them as spam. */
      const complains = async ({ id } = { id: '' }) => {
        await db.sql`
          UPDATE messages SET provider_id = ${`re_${id}`} WHERE lead_id = ${id} AND sequence_step = 2
        `;
        await db.sql`
          INSERT INTO email_harm (provider_id, reason, at) VALUES (${`re_${id}`}, 'complaint', ${now})
        `;
        await db.sql`UPDATE leads SET status = 'complained' WHERE id = ${id}`;
      };
      const wave = async () => {
        const [row] = await db.sql<{ at: Date | null; by: string | null }[]>`
          SELECT paused_at AS at, paused_by AS by FROM lead_waves WHERE id = ${waveId}
        `;
        return row && { ...row };
      };
      // The last E2 went long ago, and there is no news yet.
      await complains(all[0]);
      await look();
      expect(await wave()).toEqual({ at: now, by: null });
      expect(alerts.map(({ key }) => key)).toEqual([expect.stringContaining(waveId)]);
      await open(20);
      await tell();
      expect(await minute()).toEqual([]);
      await setWavePaused(db.sql, waveId, false, { founderId, reason: 'One of ten', now });
      expect((await minute()).filter((outcome) => outcome === 'sent')).toHaveLength(9);
      // Once E3 has gone too there is nothing left to pause.
      await complains(all[1]);
      await look();
      expect(await wave()).toEqual({ at: null, by: null });
    });

    it('get none about a playtest that is over, or nearly: theirs waits for the next', async () => {
      const { one } = await leads(1, 30, 26);
      await open(3);
      await tell();
      expect(await minute()).toEqual([]);
      await open(4);
      await look();
      await endPlaytest(app, 'horror', by());
      expect(await send()).toEqual(['paused']);
      expect(await minute()).toEqual([]);
      await open(20, 'cozy');
      await tell('cozy');
      expect(await minute()).toEqual(['sent']);
      expect(last()?.subject).toBe('Play Cozy platformer before it’s out');
      expect(await stepsOf(one.id)).toEqual([1, 2, '3 paused', 3]);
    });

    it('get no second one after one that may have arrived', async () => {
      const { one } = await leads(1, 30, 26);
      await open(20);
      await tell();
      losingAnswers = true;
      expect(await minute()).toEqual(['lost']);
      losingAnswers = false;
      await endPlaytest(app, 'horror', by());
      expect(await send()).toEqual(['held']);
      now = inDays(1);
      expect(await send()).toEqual(['send_failed']);
      await open(20, 'cozy');
      await tell('cozy');
      expect(await minute()).toEqual([]);
      expect(await stepsOf(one.id)).toEqual([1, 2, '3 send_failed']);
    });

    it('get theirs at a hundred an hour', async () => {
      await leads(E3_PER_HOUR + 5, 30, 26);
      await open(20);
      await tell();
      expect((await look()).leads.queued).toHaveLength(E3_PER_HOUR);
      /** Changes the emails that were queued, whose times are the database's own. */
      const change = (what: Record<string, unknown>) =>
        db.sql.begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`UPDATE messages SET ${tx(what)} WHERE template_id = 'lead.e3'`;
        });
      // They all went, so only the hour holds the others.
      await change({ sent_at: now });
      expect(await look()).toMatchObject({ leads: { queued: [], held: [3] } });
      await change({ created_at: new Date(Date.now() - HOUR) });
      expect((await look()).leads.queued).toHaveLength(5);
    });

    it('wait for approved words, and the founders hear of it', async () => {
      const wording = (await listVariants(db.sql)).find(
        ({ step, status }) => step === 'e3_playtest' && status === 'approved',
      );
      await leads(2, 30, 26);
      await retireVariant(db.sql, wording?.id ?? '', by());
      await look();
      expect(alerts).toEqual([]);
      await open(20);
      await tell();
      expect(await look()).toMatchObject({ leads: { queued: [], waiting: { 3: 2 } } });
      expect(alerts).toMatchObject([{ key: waitingAlertKey(3), detail: { leads: 2 } }]);
    });
  });
});
