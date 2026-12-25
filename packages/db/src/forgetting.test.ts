import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { RETENTION_DAYS } from '@sp/config';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  forgetAccountCases,
  forgetClosedCounts,
  forgetDownloads,
  forgetEmailNotices,
  forgetGoneGames,
  forgetLaunchSignups,
  forgetLeads,
  forgetOrderNetworks,
  forgetOrderTraces,
  forgetPaymentMessages,
  forgetPlaySessions,
  forgetQueueItems,
  forgetReplies,
  forgetSightings,
  forgetSignupNetworks,
  forgetUnconfirmedSignups,
} from './forgetting';
import { seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2026-12-24T04:53:00Z');
/** So many days before now, and a little more or less when it matters. */
const ago = (days: number, minutes = 0) =>
  new Date(NOW.getTime() - days * 86_400_000 - minutes * 60_000);
const HASH = 'ab'.repeat(32);

/** The Privacy Policy's periods, kept by the database itself (M1b.47), as the application role. */
describe('forgetting what was kept long enough', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let variantId: string;

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [variant] = await db.sql<{ id: string }[]>`SELECT id FROM message_variants LIMIT 1`;
    variantId = variant?.id ?? '';
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM reply_answers`;
    await db.sql`DELETE FROM inbound_replies`;
    await db.sql`DELETE FROM messages`;
    await db.sql`DELETE FROM leads`;
    await db.sql`DELETE FROM notify_signups`;
    await db.sql`DELETE FROM founder_queue_items`;
    await db.sql`DELETE FROM email_harm`;
    await db.sql`DELETE FROM message_send_attempts`;
    await db.sql`UPDATE games SET status = 'announced'`;
  });

  /** What is due at `NOW` when it is kept for so many days. */
  const old = (days: number, limit = 100) => ({ before: ago(days), limit });
  const count = async (table: string) => {
    const [row] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${db.sql(table)}`;
    return row?.n;
  };

  const lead = async (name: string, more: Record<string, unknown> = {}) => {
    const email = `${name}@form.test`;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads ${db.sql({
        ...{ email, email_normalized: email, name, mx_ok: true, import_batch_id: randomUUID() },
        ...{ status: 'in_sequence', created_at: ago(800), ...more },
      })} RETURNING id
    `;
    return row?.id ?? '';
  };
  const message = async (to: string, more: Record<string, unknown>) => {
    const id = randomUUID();
    await db.sql`
      INSERT INTO messages ${db.sql({
        ...{ id, recipient: to, kind: 'service', template_id: 'note' },
        ...{ idempotency_key: `test:${id}`, created_at: ago(790), ...more },
      })}
    `;
    return id;
  };
  /** An email of the sequence to a lead. */
  const step = (leadId: string, name: string, more: Record<string, unknown> = {}) =>
    message(`${name}@form.test`, {
      ...{ lead_id: leadId, kind: 'sequence', sequence_step: 1, variant_id: variantId, ...more },
    });
  const reply = async (more: Record<string, unknown> = {}) => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO inbound_replies ${db.sql({
        ...{ sender: 'someone@reply.test', provider_message_id: randomUUID() },
        ...{ body_encrypted: Buffer.alloc(40, 7), body_key_version: 1 },
        ...{ received_at: ago(700), settled_at: ago(699), ...more },
      })} RETURNING id
    `;
    return row?.id ?? '';
  };

  it('holds to the periods of the configuration, each function to one', async () => {
    const held = await db.sql<{ what: keyof typeof RETENTION_DAYS; days: number }[]>`
      SELECT what, retention_days(what) AS days FROM retention_periods ORDER BY what
    `;
    for (const { what, days } of held) expect([what, days]).toEqual([what, RETENTION_DAYS[what]]);
    const asked = await db.sql<{ what: string }[]>`
      SELECT DISTINCT (regexp_match(prosrc, 'PERFORM check_period_over\\(''(\\w+)'''))[1] AS what
      FROM pg_proc WHERE proname LIKE 'forget%' AND prosrc LIKE '%check_period_over(%' ORDER BY 1
    `;
    expect(asked.length).toBeGreaterThan(15);
    expect(held.map(({ what }) => what)).toEqual(asked.map(({ what }) => what));
    const [none] = await db.sql`SELECT retention_days('anything else') AS days`;
    expect(none).toEqual({ days: null });
    // The application can read them, and that is all.
    await expect(app`UPDATE retention_periods SET days = 1`).rejects.toThrow('permission denied');
    await expect(app`DELETE FROM retention_periods`).rejects.toThrow('permission denied');
  });

  it('refuses to forget what is younger than its period, whatever it is asked', async () => {
    const functions = [
      [forgetSightings, RETENTION_DAYS.sightings],
      [forgetUnconfirmedSignups, RETENTION_DAYS.unconfirmedSignups],
      [forgetLaunchSignups, RETENTION_DAYS.launchSignups],
      [forgetSignupNetworks, RETENTION_DAYS.signupNetworks],
      [forgetLeads, RETENTION_DAYS.leads],
      [forgetReplies, RETENTION_DAYS.replies],
      [forgetEmailNotices, RETENTION_DAYS.notices],
      [forgetQueueItems, RETENTION_DAYS.queueItems],
      [forgetAccountCases, RETENTION_DAYS.accountCases],
      [forgetClosedCounts, RETENTION_DAYS.closedCounts],
      [forgetOrderNetworks, RETENTION_DAYS.orderNetworks],
      [forgetOrderTraces, RETENTION_DAYS.orderTraces],
      [forgetPaymentMessages, RETENTION_DAYS.paymentMessages],
      [forgetDownloads, RETENTION_DAYS.downloads],
      [forgetPlaySessions, RETENTION_DAYS.playSessions],
      [forgetGoneGames, RETENTION_DAYS.goneGames],
    ] as const;
    for (const [forget, days] of functions) {
      // This is held against the database's own clock, with a day to spare for another one.
      const before = (n: number) => new Date(Date.now() - n * 86_400_000);
      const refused = `are kept for ${days} days`;
      await expect(forget(app, { before: before(days - 2), limit: 9 })).rejects.toThrow(refused);
      expect(await forget(app, { before: before(days), limit: 9 })).toBe(0);
    }
    await expect(app`SELECT forget_leads(NULL, 10)`).rejects.toThrow('are kept for 365 days');
  });

  it('is the only way for the application to delete any of it', async () => {
    const tables = [
      ...['leads', 'messages', 'inbound_replies', 'reply_answers', 'notify_signups', 'users'],
      ...['account_sightings', 'founder_queue_items', 'email_harm', 'funnel_events', 'creators'],
      ...['visit_totals', 'creator_closures', 'terms_acceptances', 'audit_log', 'account_notices'],
      ...['account_cases', 'orders', 'stripe_events', 'downloads', 'play_sessions', 'game_events'],
      ...['licence_tokens', 'entitlements'],
    ];
    for (const table of tables) {
      await expect(app`DELETE FROM ${app(table)}`, table).rejects.toThrow('permission denied');
    }
    const milestone = { subject_id: randomUUID(), event: 'creator.link_live', source: 'test' };
    await db.sql`INSERT INTO funnel_events ${db.sql({ ...milestone, occurred_at: NOW })}`;
    // Not by its owner either: only the function that knows whose they are.
    await expect(db.sql`DELETE FROM funnel_events`).rejects.toThrow('append-only');
    await expect(db.sql`UPDATE funnel_events SET source = 'x'`).rejects.toThrow('append-only');
    await expect(app`SELECT check_period_over('leads', now())`).rejects.toThrow('permission');
  });

  it('deletes where a dashboard was opened from after 90 days', async () => {
    const { userId } = await seedCreator(db.sql, 'sighted');
    for (const seen of [ago(90, 1), ago(91), ago(89)]) {
      await db.sql`
        INSERT INTO account_sightings (user_id, kind, value_hash, seen_at)
        VALUES (${userId}, 'device', ${HASH}, ${seen})
      `;
    }
    expect(await forgetSightings(app, old(90, 1))).toBe(1);
    expect(await forgetSightings(app, old(90))).toBe(1);
    const left = await db.sql`SELECT seen_at FROM account_sightings`;
    expect(left.map((row) => row.seen_at as Date)).toEqual([ago(89)]);
  });

  describe('notify-me sign-ups', () => {
    const signup = async (name: string, more: Record<string, unknown> = {}) => {
      const email = `${name}@notify.test`;
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO notify_signups ${db.sql({
          ...{ game_id: game?.id ?? '', email, email_normalized: email, consent_version: 1 },
          ...{ confirm_token_hash: randomUUID().replaceAll('-', '').repeat(2), ip_hmac: HASH },
          ...{ ip_key_version: 1, created_at: ago(200), ...more },
        })} RETURNING id
      `;
      return { id: row?.id ?? '', email };
    };
    const emailTo = (to: { id: string; email: string }, more: Record<string, unknown>) =>
      message(to.email, { notify_signup_id: to.id, ...more });
    const left = async () => {
      const rows = await db.sql<{ email: string }[]>`SELECT email FROM notify_signups ORDER BY 1`;
      return rows.map(({ email }) => email.split('@')[0]);
    };

    it('go after 30 days unless confirmed, with the email about them', async () => {
      const stale = await signup('stale', { created_at: ago(30, 1) });
      await signup('fresh', { created_at: ago(29) });
      await signup('sure', { confirmed_at: ago(199) });
      const sent = await emailTo(stale, { sent_at: ago(30), provider_id: 'mail-1' });
      await db.sql`INSERT INTO email_harm VALUES ('mail-1', 'bounce', ${ago(30)})`;
      await db.sql`
        INSERT INTO message_send_attempts (message_id, started_at) VALUES (${sent}, ${ago(30)})
      `;
      expect(await forgetUnconfirmedSignups(app, old(30))).toBe(1);
      expect(await left()).toEqual(['fresh', 'sure']);
      // Nothing is left of the email, or of what became of it.
      for (const table of ['messages', 'email_harm', 'message_send_attempts']) {
        expect(await count(table), table).toBe(0);
      }
    });

    it('go 90 days after their launch email, or after the list closed without one', async () => {
      const told = await signup('told', { confirmed_at: ago(199) });
      const late = await signup('late', { confirmed_at: ago(199) });
      const waiting = await signup('waiting', { confirmed_at: ago(199) });
      await signup('left_out', { confirmed_at: ago(199) });
      // While the game is not out they stay, however long that takes.
      expect(await forgetLaunchSignups(app, old(90))).toBe(0);

      await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'horror'`;
      await db.sql`UPDATE games SET notify_closed_at = ${ago(90, 1)} WHERE slug = 'horror'`;
      await emailTo(told, { kind: 'launch', sent_at: ago(90, 1) });
      await emailTo(late, { kind: 'launch', sent_at: ago(89) });
      await emailTo(waiting, { kind: 'launch', created_at: ago(90) });
      expect(await forgetLaunchSignups(app, old(90))).toBe(2);
      expect(await left()).toEqual(['late', 'waiting']);
      expect(await count('messages')).toBe(2);
    });

    it('lose the hash of their network after 90 days, and nothing else', async () => {
      await signup('early', { created_at: ago(90, 1), confirmed_at: ago(89) });
      await signup('later', { created_at: ago(89) });
      const about = () => db.sql`
        SELECT split_part(email, '@', 1) AS who, ip_hmac, ip_key_version, confirmed_at
        FROM notify_signups ORDER BY 1
      `;
      expect(await forgetSignupNetworks(app, old(90))).toBe(1);
      expect(await forgetSignupNetworks(app, old(90))).toBe(0);
      expect([...(await about())]).toEqual([
        { who: 'early', ip_hmac: null, ip_key_version: null, confirmed_at: ago(89) },
        { who: 'later', ip_hmac: HASH, ip_key_version: 1, confirmed_at: null },
      ]);
    });

    it('count from the day the list closed, which the game keeps by itself', async () => {
      const closed = async () => {
        const [game] = await db.sql`
          SELECT status, notify_closed_at IS NOT NULL AS closed FROM games WHERE slug = 'horror'
        `;
        return game;
      };
      expect(await closed()).toEqual({ status: 'announced', closed: false });
      await db.sql`
        UPDATE games SET status = 'playtest', playtest_ends_at = ${ago(1)} WHERE slug = 'horror'
      `;
      expect(await closed()).toEqual({ status: 'playtest', closed: false });
      await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'horror'`;
      await db.sql`UPDATE games SET notify_closed_at = ${ago(50)} WHERE slug = 'horror'`;
      await db.sql`UPDATE games SET status = 'retired' WHERE slug = 'horror'`;
      const [kept] = await db.sql`SELECT notify_closed_at FROM games WHERE slug = 'horror'`;
      expect(kept).toEqual({ notify_closed_at: ago(50) });
      await db.sql`UPDATE games SET status = 'announced' WHERE slug = 'horror'`;
      expect(await closed()).toEqual({ status: 'announced', closed: false });
    });
  });

  describe('leads', () => {
    const names = async () => {
      const rows = await db.sql<{ name: string }[]>`SELECT name FROM leads ORDER BY name`;
      return rows.map(({ name }) => name);
    };

    it('go with every email to them, a year after the last one', async () => {
      const quiet = await lead('quiet');
      await step(quiet, 'quiet', { sent_at: ago(500), provider_id: 'mail-2' });
      await db.sql`INSERT INTO email_harm VALUES ('mail-2', 'complaint', ${ago(499)})`;
      await step(quiet, 'quiet', {
        ...{ sequence_step: 2, sent_at: ago(365, 1), provider_id: 'mail-3' },
      });
      await step(quiet, 'quiet', {
        ...{ sequence_step: 3, created_at: ago(100), cancelled_at: ago(100) },
        ...{ cancel_reason: 'streamer_action' },
      });
      const recent = await lead('recent');
      await step(recent, 'recent', { sent_at: ago(500) });
      await step(recent, 'recent', { sequence_step: 2, sent_at: ago(364) });
      const queued = await lead('queued');
      await step(queued, 'queued', { created_at: ago(300) });
      await lead('never_written', { created_at: ago(365, 1), status: 'imported' });
      await lead('new', { created_at: ago(364), status: 'imported' });
      const opened = { subject_id: quiet, event: 'lead.engaged', source: 'join_page' };
      await db.sql`INSERT INTO funnel_events ${db.sql({ ...opened, occurred_at: ago(499) })}`;

      expect(await forgetLeads(app, old(365))).toBe(2);
      expect(await names()).toEqual(['new', 'queued', 'recent']);
      const kept = await db.sql`SELECT DISTINCT lead_id FROM messages`;
      expect(new Set(kept.map((row) => row.lead_id as string))).toEqual(new Set([recent, queued]));
      expect(await count('email_harm')).toBe(0);
      // How many there were stays, under a number that is nobody's any more.
      const [event] = await db.sql`SELECT event FROM funnel_events WHERE subject_id = ${quiet}`;
      expect(event).toEqual({ event: 'lead.engaged' });
    });

    it('stay while a wave has them, and while somebody owes them an answer', async () => {
      const wave = async (startsAt: Date, cancelled = false) => {
        const { userId } = await seedCreator(db.sql, `planner_${randomUUID().slice(0, 8)}`);
        const [row] = await db.sql<{ id: string }[]>`
          INSERT INTO lead_waves ${db.sql({
            starts_at: startsAt,
            ...(cancelled && {
              ...{ cancelled_at: ago(1), cancel_reason: 'not now', cancelled_by: userId },
            }),
          })} RETURNING id
        `;
        return row?.id ?? '';
      };
      await lead('planned', { wave_id: await wave(ago(-3)) });
      await lead('called_off', { wave_id: await wave(ago(-4), true) });
      await lead('long_ago', { wave_id: await wave(ago(366)) });
      const asked = await lead('asked');
      const question = await reply({ lead_id: asked, settled_at: null });

      expect(await forgetLeads(app, old(365))).toBe(2);
      expect(await names()).toEqual(['asked', 'planned']);
      await db.sql`UPDATE inbound_replies SET settled_at = ${NOW} WHERE id = ${question}`;
      expect(await forgetLeads(app, old(365))).toBe(1);
      expect(await names()).toEqual(['planned']);
    });

    it('leave what they wrote to its own period, without the answer to it', async () => {
      const { userId: founder } = await seedCreator(db.sql, 'answers');
      await db.sql`INSERT INTO founders (user_id) VALUES (${founder})`;
      const wrote = await lead('wrote', { status: 'engaged' });
      const words = await reply({ lead_id: wrote, received_at: ago(100) });
      const [item] = await db.sql<{ id: string }[]>`
        INSERT INTO founder_queue_items ${db.sql({
          ...{ kind: 'reply', subject: `inbound_reply:${words}`, created_at: ago(400) },
          ...{ status: 'resolved', resolution: 'answer', resolved_by: founder },
          ...{ resolved_at: ago(399) },
        })} RETURNING id
      `;
      await db.sql.begin(async (tx) => {
        const id = randomUUID();
        await tx`
          INSERT INTO messages ${tx({
            ...{ id, recipient: 'wrote@form.test', lead_id: wrote, kind: 'reply' },
            ...{ template_id: 'reply_answer', idempotency_key: `reply:${id}` },
            ...{ created_at: ago(399), sent_at: ago(399) },
          })}
        `;
        await tx`
          INSERT INTO reply_answers ${tx({
            ...{ reply_id: words, queue_item_id: item?.id ?? '', message_id: id },
            ...{ body_encrypted: Buffer.alloc(40, 8), body_key_version: 1, signature: 'Nia' },
            ...{ sent_by: founder, created_at: ago(399) },
          })}
        `;
      });
      expect(await forgetLeads(app, old(365))).toBe(1);
      const [stranger] = await db.sql`SELECT lead_id, creator_id FROM inbound_replies`;
      expect(stranger).toEqual({ lead_id: null, creator_id: null });
      for (const table of ['leads', 'messages', 'reply_answers']) {
        expect(await count(table), table).toBe(0);
      }
    });

    it('that join at the same moment are never lost', async () => {
      const { creatorId } = await seedCreator(db.sql, 'joining');
      const joining = await lead('joining');
      const other = await lead('other');
      let forgotten: Promise<number> = Promise.resolve(-1);
      await db.sql.begin(async (tx) => {
        // The sign-in holds the lead, so the job passes it by.
        await tx`
          UPDATE leads SET status = 'signed_up', creator_id = ${creatorId} WHERE id = ${joining}
        `;
        forgotten = forgetLeads(app, old(365));
        expect(await forgotten).toBe(1);
      });
      expect(await names()).toEqual(['joining']);
      expect(other).not.toBe(joining);
      expect(await forgetLeads(app, old(365))).toBe(0);

      // An email queued to somebody whom the job holds finds them gone.
      const held = await lead('held');
      let queued: Promise<string> | undefined;
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE sp_app`;
        await tx`SELECT forget_leads(${ago(365)}, 100)`;
        queued = step(held, 'held');
        queued.catch(() => undefined);
        await someoneWaits(db.sql);
      });
      await expect(queued).rejects.toThrow('foreign key');
      expect(await count('messages')).toBe(0);
    });
  });

  it('deletes what people wrote after a year, with our draft and our answer', async () => {
    const gone = await reply({ received_at: ago(365, 1) });
    const kept = await reply({ received_at: ago(364) });
    for (const reply_id of [gone, kept]) {
      const draft = { reply_id, asked_at: ago(364), outcome: 'unavailable', finished_at: ago(364) };
      await db.sql`INSERT INTO reply_drafts ${db.sql(draft)}`;
    }
    expect(await forgetReplies(app, old(365))).toBe(1);
    const left = await db.sql`
      SELECT r.id FROM inbound_replies r JOIN reply_drafts d ON d.reply_id = r.id
    `;
    expect([...left]).toEqual([{ id: kept }]);
    expect(await count('reply_drafts')).toBe(1);
  });

  it('deletes a bounce of an email we have no other record of after 90 days', async () => {
    const leadId = await lead('bounced');
    await step(leadId, 'bounced', { sent_at: ago(300), provider_id: 'known' });
    for (const [provider, at] of [
      ...([['known', ago(300)]] as const),
      ...([['alert', ago(90, 1)]] as const),
      ...([['alert-2', ago(89)]] as const),
    ]) {
      await db.sql`INSERT INTO email_harm VALUES (${provider}, 'bounce', ${at})`;
    }
    expect(await forgetEmailNotices(app, old(90))).toBe(1);
    const left = await db.sql`SELECT provider_id FROM email_harm ORDER BY 1`;
    expect(left.map((row) => row.provider_id as string)).toEqual(['alert-2', 'known']);
  });

  it('deletes a case of the founder queue 24 months after its decision', async () => {
    const { userId } = await seedCreator(db.sql, 'decider');
    const item = (subject: string, more: Record<string, unknown>) => db.sql`
      INSERT INTO founder_queue_items ${db.sql({
        ...{ kind: 'support', subject: `support_thread:${subject}`, created_at: ago(900), ...more },
      })}
    `;
    const decided = (at: Date) => ({
      ...{ status: 'resolved', resolution: 'done', resolved_by: userId, resolved_at: at },
    });
    await item('old', decided(ago(730, 1)));
    await item('lapsed', { status: 'defaulted', resolution: 'approve', resolved_at: ago(731) });
    await item('newer', decided(ago(729)));
    await item('open', {});
    expect(await forgetQueueItems(app, old(730))).toBe(2);
    const left = await db.sql`SELECT subject FROM founder_queue_items ORDER BY 1`;
    expect(left.map((row) => row.subject as string)).toEqual([
      'support_thread:newer',
      'support_thread:open',
    ]);
  });

  it('deletes a case about an account 24 months after it ended, and never an open one', async () => {
    const { userId, creatorId } = await seedCreator(db.sql, 'in_a_case');
    const add = (facts: string, endedAt: Date | null) => {
      const suspension = { suspended_at: ago(900), suspended_by: userId, suspended_for: 'fraud' };
      const ended = { ended_at: endedAt, outcome: endedAt ? 'lifted' : null };
      const stored = { creator_id: creatorId, opened_at: ago(900), looked_at: ago(800), facts };
      return app`INSERT INTO account_cases ${app({ ...stored, ...suspension, ...ended })}`;
    };
    await add('older', ago(731));
    await add('old', ago(730, 1));
    await add('newer', ago(729));
    await add('open', null);
    expect(await forgetAccountCases(app, old(730, 1))).toBe(1);
    expect(await forgetAccountCases(app, old(730))).toBe(1);
    const left = await db.sql`SELECT facts FROM account_cases ORDER BY 1`;
    expect(left.map((row) => row.facts as string)).toEqual(['newer', 'open']);
  });

  it('deletes the totals and milestones of an account closed 24 months ago, once', async () => {
    const seed = async (name: string, closedAt: Date | null, reopened = false) => {
      const { userId, creatorId } = await seedCreator(db.sql, name);
      const [code] = await db.sql<{ id: string }[]>`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        VALUES (${name.toUpperCase()}, ${creatorId}, true) RETURNING id
      `;
      const codeId = code?.id ?? '';
      const minute = new Date('2024-01-05T10:00:00Z');
      await db.sql`INSERT INTO visit_totals (code_id, day, visits) VALUES (${codeId}, '2024-01-05', 9)`;
      await db.sql`INSERT INTO command_hits VALUES (${codeId}, 'game', ${minute}, 3, true)`;
      const event = { subject_id: creatorId, event: 'creator.activated', source: 'stream' };
      await db.sql`INSERT INTO funnel_events ${db.sql({ ...event, occurred_at: minute })}`;
      await db.sql`
        UPDATE creators SET activated_at = ${minute},
                            status = ${closedAt && !reopened ? 'closed' : 'active'}
        WHERE id = ${creatorId}
      `;
      if (closedAt) {
        const closure = { creator_id: creatorId, closed_at: closedAt, cause: 'asked' };
        await app`INSERT INTO creator_closures ${app(closure)}`;
      }
      if (reopened) {
        await db.sql`
          UPDATE creator_closures SET reopened_at = ${ago(700)}, closed_user_id = ${userId}
          WHERE creator_id = ${creatorId}
        `;
      }
      return { creatorId, codeId };
    };
    const gone = await seed('long_gone', ago(730, 1));
    const closed = await seed('closed', ago(729));
    const open = await seed('open_still', null);
    const back = await seed('came_back', ago(731), true);
    const left = async ({ creatorId, codeId }: typeof gone) => {
      const [row] = await db.sql`
        SELECT (SELECT count(*)::int FROM visit_totals WHERE code_id = ${codeId}) AS visits,
               (SELECT count(*)::int FROM command_hits WHERE code_id = ${codeId}) AS commands,
               (SELECT count(*)::int FROM funnel_events WHERE subject_id = ${creatorId}) AS events,
               (SELECT activated_at IS NOT NULL FROM creators WHERE id = ${creatorId}) AS activated,
               (SELECT code FROM creator_codes WHERE id = ${codeId}) AS code
      `;
      return row;
    };
    expect(await forgetClosedCounts(app, old(730))).toBe(1);
    const all = { visits: 1, commands: 1, events: 1, activated: true };
    expect(await left(gone)).toEqual({
      ...{ visits: 0, commands: 0, events: 0, activated: false, code: 'LONG_GONE' },
    });
    expect(await left(closed)).toEqual({ ...all, code: 'CLOSED' });
    expect(await left(open)).toEqual({ ...all, code: 'OPEN_STILL' });
    expect(await left(back)).toEqual({ ...all, code: 'CAME_BACK' });
    expect(await forgetClosedCounts(app, old(730))).toBe(0);
  });
});

/** A new table says there what it holds of a person, for how long, and what deletes it. */
it('is written down for every table, in docs/db.md', () => {
  const read = (path: string) =>
    readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
  const { tables } = JSON.parse(read('../schema-snapshot.json')) as { tables: object };
  const [, section = ''] = read('../../../docs/db.md').split('### What we hold of people\n');
  const rows = (section.split(/^## /m)[0] ?? '')
    .split('\n')
    .filter((line) => line.startsWith('| `'));
  const named = rows.flatMap((row) => [...(row.split('|')[1] ?? '').matchAll(/`([a-z_]+)`/g)]);
  expect(named.map(([, table]) => table).sort()).toEqual(Object.keys(tables).sort());
});
