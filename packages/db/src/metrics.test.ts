import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedStreamer, type SeededStreamer } from './fixtures';
import {
  activationByMonth,
  activationPace,
  conversionByMonth,
  engagementByWeek,
  postingByMonth,
  referralFigures,
  repeatByMonth,
} from './metrics';
import { seedSale, seedTakenBack } from './money-fixtures';
import {
  seedCreator,
  seedPaidOrder,
  useMigratedDatabase,
  type TestAttribution,
} from './test-helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The metrics of plan 11.8 on seeded events, as the application role. */
describe('the funnel’s metrics (plan 11.8, P32)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      // A session whose own day, week and month begin four hours before ours.
      connection: { options: '-c role=sp_app -c TimeZone=Asia/Dubai' },
      onnotice: () => undefined,
    });
  });
  afterAll(() => app.end({ timeout: 5 }));

  describe('1. lead engagement', () => {
    const MONDAY = new Date('2027-03-01T00:00:00.000Z');
    const after = (from: Date, ms: number) => new Date(from.getTime() + ms);

    beforeEach(async () => {
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM funnel_events`;
        await tx`DELETE FROM email_harm`;
        await tx`DELETE FROM messages`;
        await tx`DELETE FROM leads`;
      });
    });

    /** A lead whose first email went at `sentAt`; `events` say what they did, and when. */
    const emailed = async (
      sentAt: Date | null,
      events: readonly [event: string, at: Date][] = [],
      step = 1,
    ) => {
      made += 1;
      const email = `lead_${made}@example.com`;
      const [lead] = await db.sql<{ id: string }[]>`
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
        VALUES (${email}, ${email}, ${randomUUID()}, true) RETURNING id
      `;
      const leadId = lead?.id ?? '';
      const providerId = sentAt && `email-${made}`;
      await db.sql`
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id,
                              idempotency_key, sent_at, provider_id)
        VALUES (${email}, ${leadId}, 'sequence', ${step}, ${`lead.e${step}`},
                ${`sequence:${leadId}:${step}`}, ${sentAt}, ${providerId})
      `;
      for (const [event, occurredAt] of events) {
        await db.sql`
          INSERT INTO funnel_events (subject_id, event, occurred_at, source)
          VALUES (${leadId}, ${event}, ${occurredAt}, 'oauth_callback')
        `;
      }
      return { leadId, providerId };
    };
    const engaged = (at: Date): [string, Date][] => [['lead.engaged', at]];

    it('counts who engaged within 72 hours and 14 days of their own first email', async () => {
      const sent = after(MONDAY, 10 * HOUR);
      await emailed(sent);
      await emailed(sent, [['lead.join_clicked', after(sent, HOUR)]]);
      await emailed(sent, engaged(after(sent, 72 * HOUR - 1)));
      await emailed(sent, engaged(after(sent, 72 * HOUR)));
      await emailed(sent, engaged(after(sent, 14 * DAY - 1)));
      await emailed(sent, engaged(after(sent, 14 * DAY)));
      // The clock of each starts with their own email, later in the week for this one.
      const late = after(MONDAY, 6 * DAY);
      await emailed(late, engaged(after(late, 71 * HOUR)));
      // Whoever had engaged by then was not brought by it.
      await emailed(sent, engaged(after(sent, -HOUR)));
      expect(await engagementByWeek(app, MONDAY)).toEqual([
        { from: MONDAY, lastSent: late, leads: 8, fast: 2, engaged: 4 },
      ]);
    });

    it('over the leads whose first email arrived: sent, and it did not bounce', async () => {
      await emailed(MONDAY, engaged(after(MONDAY, HOUR)));
      await emailed(null);
      const bounced = await emailed(after(MONDAY, DAY));
      const complained = await emailed(after(MONDAY, HOUR));
      await db.sql`
        INSERT INTO email_harm (provider_id, reason, at) VALUES
          (${bounced.providerId}, 'bounce', ${after(MONDAY, DAY)}),
          (${complained.providerId}, 'complaint', ${after(MONDAY, DAY)})
      `;
      // A second email starts no window of its own.
      await emailed(after(MONDAY, 2 * DAY), engaged(after(MONDAY, 3 * DAY)), 2);
      expect(await engagementByWeek(app, MONDAY)).toEqual([
        { from: MONDAY, lastSent: after(MONDAY, HOUR), leads: 2, fast: 1, engaged: 1 },
      ]);
    });

    it('by the week the first email went in, from Monday to Sunday in UTC', async () => {
      const sunday = after(MONDAY, -1);
      const nextSunday = after(MONDAY, 7 * DAY - 1);
      for (const at of [after(MONDAY, -7 * DAY - 1), sunday, MONDAY, nextSunday]) {
        await emailed(at);
      }
      const week = (from: Date, lastSent: Date, leads: number) => ({
        from,
        lastSent,
        leads,
        fast: 0,
        engaged: 0,
      });
      expect(await engagementByWeek(app, after(MONDAY, -7 * DAY))).toEqual([
        week(MONDAY, nextSunday, 2),
        week(after(MONDAY, -7 * DAY), sunday, 1),
      ]);
      expect(await engagementByWeek(app, after(MONDAY, 7 * DAY))).toEqual([]);
    });
  });

  describe('5. posting streamers', () => {
    beforeEach(async () => {
      await db.sql`DELETE FROM streams`;
      await db.sql`DELETE FROM videos`;
      await db.sql`DELETE FROM orders`;
    });

    const at = (iso: string) => new Date(`2027-${iso}Z`);
    const joined = async (when = at('01-01T00:00:00')) => {
      made += 1;
      const { creatorId } = await seedCreator(db.sql, `poster_${made}`);
      await db.sql`UPDATE creators SET created_at = ${when} WHERE id = ${creatorId}`;
      return creatorId;
    };
    const streamed = (creatorId: string, startedAt: Date) => db.sql`
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                           started_at, evidence)
      VALUES (${creatorId}, 'twitch', '4711', ${`stream-${(made += 1)}`}, ${startedAt}, '{}')
    `;
    const published = (creatorId: string, publishedAt: Date | null) => db.sql`
      INSERT INTO videos (creator_id, platform, platform_video_id, platform_channel_id,
                          published_at, evidence)
      VALUES (${creatorId}, 'youtube', ${`video-${(made += 1)}`}, ${`UC${'x'.repeat(22)}`},
              ${publishedAt}, '{}')
    `;
    const sold = async (
      paidAt: Date,
      status: string,
      attribution: TestAttribution = 'credited',
    ) => {
      const { orderId } = await seedPaidOrder(db.sql, `sale_${(made += 1)}`, { attribution });
      await db.sql.begin(async (tx) => {
        // An order keeps the day it was paid on.
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE orders SET paid_at = ${paidAt}, status = ${status} WHERE id = ${orderId}`;
      });
    };
    const month = (first: string, streamers: number, sales = 0) => ({
      from: at(`${first}-01T00:00:00`),
      streamers,
      sales,
    });
    const JANUARY = at('01-01T00:00:00');

    it('counts everybody once a month, whatever they posted, by the month in UTC', async () => {
      const [maya, alex] = [await joined(), await joined()];
      await streamed(maya, at('02-28T23:59:59'));
      await published(maya, at('02-01T00:00:00'));
      await streamed(alex, at('02-10T12:00:00'));
      await published(alex, at('03-01T00:00:00'));
      // Not dated by YouTube yet.
      await published(maya, null);
      expect(await postingByMonth(app, JANUARY)).toEqual([month('03', 1), month('02', 2)]);
      expect(await postingByMonth(app, at('03-01T00:00:00'))).toEqual([month('03', 1)]);
    });

    it('counts a streamer from the month they joined, not for what they made before', async () => {
      const maya = await joined(at('03-20T09:00:00'));
      for (const day of ['02-28', '03-02', '04-01']) await published(maya, at(`${day}T00:00:00`));
      expect(await postingByMonth(app, JANUARY)).toEqual([month('04', 1), month('03', 1)]);
    });

    it('beside the credited sales that still stand, by the month they were paid in', async () => {
      const maya = await joined();
      await streamed(maya, at('02-10T12:00:00'));
      for (const status of ['paid', 'partially_refunded', 'disputed', 'refunded', 'dispute_lost']) {
        await sold(at('02-11T12:00:00'), status);
      }
      for (const attribution of ['self_purchase', 'no_code'] as const) {
        await sold(at('02-12T12:00:00'), 'paid', attribution);
      }
      await sold(at('04-01T00:00:00'), 'paid');
      expect(await postingByMonth(app, JANUARY)).toEqual([month('04', 0, 1), month('02', 1, 3)]);
      expect(await postingByMonth(app, at('04-01T00:00:00'))).toEqual([month('04', 0, 1)]);
    });
  });

  describe('2 to 4. streamers from one step to the next', () => {
    const at = (iso: string) => new Date(`2027-${iso}Z`);
    const JANUARY = at('01-01T00:00:00');
    /** How it stood on this day. */
    const by = (iso: string) => ({ since: JANUARY, now: at(iso) });
    const month = (
      first: string,
      [streamers, made, closed, closedMade]: readonly number[],
      closes: Date,
    ) => ({ from: at(`${first}-01T00:00:00`), streamers, made, closed, closedMade, closes });

    beforeEach(async () => {
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        for (const table of ['funnel_events', 'releases', 'notify_signups', 'orders']) {
          await tx`DELETE FROM ${tx(table)}`;
        }
        await tx`DELETE FROM ledger_entries`;
        await tx`DELETE FROM ledger_entry_groups`;
        await tx`DELETE FROM referral_voids`;
        await tx`DELETE FROM referrals`;
        await tx`
          UPDATE games SET status = 'announced', notify_closed_at = NULL, launched_at = NULL,
            launch_mail_hours = NULL
        `;
      });
    });

    /** The days on which a streamer came to each step. */
    const streamer = async (
      steps: Partial<Record<'code_issued' | 'activated' | 'first_sale' | 'repeat_seller', string>>,
      invitedBy?: SeededStreamer,
    ) => {
      made += 1;
      const one = await seedStreamer(db.sql, `step_${made}`, invitedBy ? { invitedBy } : {});
      for (const [step, when] of Object.entries(steps)) {
        await db.sql`
          INSERT INTO funnel_events (subject_id, event, occurred_at, source)
          VALUES (${one.creatorId}, ${`creator.${step}`}, ${at(when)}, 'test')
        `;
      }
      if (steps.activated) {
        await db.sql`
          UPDATE creators SET activated_at = ${at(steps.activated)} WHERE id = ${one.creatorId}
        `;
      }
      return one;
    };
    const buildOut = (when: Date) =>
      db.sql.begin(async (tx) => {
        // Published without the steps before it, which are tested with the releases.
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                                min_supported, size_bytes, sha256, hash_verified_at, object_key,
                                manifest, signature, key_id, published_at)
          SELECT id, 'windows', 'playtest', '1.0.0', 1, false, '1.0.0', 1, repeat('a', 64), ${when},
                 'builds/one', '', '', 'test', ${when}
          FROM games WHERE slug = 'horror'
        `;
      });
    const onSale = (when: Date) => db.sql`
      UPDATE games SET status = 'on_sale', launched_at = ${when}, launch_mail_hours = 24
      WHERE slug = 'horror'
    `;

    it('2. counts who was active within 30 days of the code, or of the first build', async () => {
      await streamer({ code_issued: '01-10T00:00:00', activated: '02-20T00:00:00' });
      expect(await activationByMonth(app, by('03-01T00:00:00'))).toEqual([]);
      await buildOut(at('01-25T12:00:00'));
      // Within 30 days of the build, on the day the 30 are over, and never.
      await streamer({ code_issued: '01-10T00:00:00', activated: '02-24T12:00:00' });
      await streamer({ code_issued: '01-11T00:00:00' });
      // By their own code: in time, too late, and before there was a build at all.
      await streamer({ code_issued: '02-10T00:00:00', activated: '03-11T23:59:59' });
      await streamer({ code_issued: '02-10T00:00:00', activated: '03-12T00:00:00' });
      const early = { code_issued: '01-02T00:00:00', activated: '01-03T00:00:00' };
      const { creatorId } = await streamer(early);
      // Another code, after their channel was renamed, begins nothing.
      await db.sql`
        INSERT INTO funnel_events (subject_id, event, occurred_at, source)
        VALUES (${creatorId}, 'creator.code_issued', ${at('02-20T00:00:00')}, 'test')
      `;
      const january = month('01', [4, 2, 4, 2], at('02-24T12:00:00'));
      const february = month('02', [2, 1, 2, 1], at('03-12T00:00:00'));
      expect(await activationByMonth(app, by('03-12T00:00:00'))).toEqual([february, january]);
      // A second before, nobody of February has had their 30 days.
      expect(await activationByMonth(app, by('03-11T23:59:59'))).toEqual([
        { ...february, closed: 0, closedMade: 0 },
        january,
      ]);
      expect(
        await activationByMonth(app, { since: at('02-01T00:00:00'), now: at('03-12T00:00:00') }),
      ).toEqual([february]);
    });

    it('2. says how many days half of them took, by month and together', async () => {
      await buildOut(at('01-05T00:00:00'));
      // Active before there was a build of ours: no days at all, and not less than none.
      await streamer({ code_issued: '01-01T00:00:00', activated: '01-02T00:00:00' });
      expect((await activationPace(app, by('03-20T00:00:00'))).all.medianDays).toBe(0);
      await streamer({ code_issued: '01-10T00:00:00', activated: '01-12T00:00:00' });
      await streamer({ code_issued: '01-10T00:00:00', activated: '01-20T00:00:00' });
      await streamer({ code_issued: '01-10T00:00:00', activated: '03-10T00:00:00' });
      await streamer({ code_issued: '01-10T00:00:00' });
      await streamer({ code_issued: '02-01T00:00:00' });
      const pace = await activationPace(app, by('03-20T00:00:00'));
      expect(pace.months).toEqual([
        { from: at('02-01T00:00:00'), streamers: 1, active: 0, medianDays: null },
        { from: at('01-01T00:00:00'), streamers: 5, active: 4, medianDays: 6 },
      ]);
      expect(pace.all).toEqual({ from: null, streamers: 6, active: 4, medianDays: 6 });
      expect(await activationPace(app, by('01-01T00:00:00'))).toEqual({
        ...{ all: { from: null, streamers: 0, active: 0, medianDays: null }, months: [] },
      });
    });

    it('3. counts sign-ups before the launch and sales after it, within 14 days', async () => {
      const signUp = async (
        { code }: SeededStreamer,
        when: string | null,
        uncounted: string | null = null,
      ) => {
        made += 1;
        const email = `fan_${made}@example.test`;
        await db.sql`
          INSERT INTO notify_signups (email, email_normalized, game_id, creator_code_id,
                                      confirm_token_hash, consent_version, confirmed_at, uncounted)
          SELECT ${email}, ${email}, g.id, c.id, ${String(made).padStart(64, '0')}, 1,
                 ${when && at(when)}, ${uncounted}
          FROM games g CROSS JOIN creator_codes c WHERE g.slug = 'horror' AND c.code = ${code}
        `;
      };
      const buys = ({ code }: SeededStreamer, when: string) =>
        seedSale(db.sql, { code, at: at(when) });
      const activated = (when: string) => streamer({ activated: when });

      const [inTime, late, unsure, bot] = [
        ...[await activated('01-10T00:00:00'), await activated('01-10T00:00:00')],
        ...[await activated('01-11T00:00:00'), await activated('01-12T00:00:00')],
      ];
      if (!inTime || !late || !unsure || !bot) throw new Error('not made');
      await signUp(inTime, '01-23T23:59:59');
      await signUp(inTime, '02-20T00:00:00');
      await signUp(late, '01-24T00:00:00');
      await signUp(unsure, null);
      await signUp(bot, '01-13T00:00:00', 'disposable');
      const january = month('01', [4, 1, 4, 1], at('01-26T00:00:00'));
      const now = by('04-01T00:00:00');
      // One that leaves the store before it was ever on sale is no launch.
      await db.sql`
        UPDATE games SET status = 'retired', notify_closed_at = ${at('01-05T00:00:00')}
        WHERE slug = 'szr'
      `;
      expect(await conversionByMonth(app, now)).toEqual({
        beforeLaunch: [january],
        afterLaunch: [],
      });

      await onSale(at('02-01T00:00:00'));
      const [sold, refunded, onlySignUp] = [
        ...[await activated('02-01T00:00:00'), await activated('02-10T00:00:00')],
        await activated('02-12T00:00:00'),
      ];
      if (!sold || !refunded || !onlySignUp) throw new Error('not made');
      // A sale that came before they were active is one too.
      await buys(sold, '01-31T00:00:00');
      const taken = await buys(refunded, '02-11T00:00:00');
      await db.sql`UPDATE orders SET status = 'refunded' WHERE id = ${taken.orderId}`;
      await signUp(onlySignUp, '02-13T00:00:00');
      // Whoever was active before the launch is judged by sign-ups, whatever they sold.
      await buys(late, '02-02T00:00:00');
      expect(await conversionByMonth(app, now)).toEqual({
        beforeLaunch: [january],
        afterLaunch: [month('02', [3, 1, 3, 1], at('02-26T00:00:00'))],
      });
    });

    it('4. counts who sold again within 60 days of their first sale', async () => {
      await streamer({ first_sale: '01-05T00:00:00', repeat_seller: '03-05T23:59:59' });
      await streamer({ first_sale: '01-05T00:00:00', repeat_seller: '03-06T00:00:00' });
      await streamer({ first_sale: '01-20T00:00:00', repeat_seller: '02-02T00:00:00' });
      await streamer({ first_sale: '02-02T00:00:00' });
      await streamer({ code_issued: '01-01T00:00:00' });
      expect(await repeatByMonth(app, by('03-06T00:00:00'))).toEqual([
        month('02', [1, 0, 0, 0], at('04-03T00:00:00')),
        // Two of the three have had their 60 days, and one of these made it.
        month('01', [3, 2, 2, 1], at('03-21T00:00:00')),
      ]);
    });

    it('gives the referral program in figures', async () => {
      const maya = await streamer({ code_issued: '01-02T00:00:00' });
      const alex = await streamer({ code_issued: '01-03T00:00:00' });
      const seller = await streamer(
        {
          code_issued: '02-03T00:00:00',
          activated: '02-10T00:00:00',
          first_sale: '02-11T00:00:00',
        },
        maya,
      );
      await streamer({ code_issued: '02-20T00:00:00' }, maya);
      await streamer({ code_issued: '02-20T00:00:00' }, alex);
      // A founder found these two to be one person.
      const { creatorId: twin } = await streamer({ code_issued: '02-21T00:00:00' }, seller);
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by)
          VALUES (${twin}, 'The same person', ${maya.userId})
        `;
      });
      await seedSale(db.sql, { code: seller.code, at: at('02-11T00:00:00') });
      const back = await seedSale(db.sql, { code: seller.code, at: at('02-12T00:00:00') });
      await seedTakenBack(db.sql, back, 'refund', at('02-13T00:00:00'));
      expect(await referralFigures(app, by('03-01T00:00:00'))).toEqual({
        months: [
          { from: at('02-01T00:00:00'), joined: 4, invited: 3, active: 1, sold: 1 },
          { from: at('01-01T00:00:00'), joined: 2, invited: 0, active: 0, sold: 0 },
        ],
        ...{ inviters: 2, withActive: 1, sales: 1, shareCents: 127n },
      });
    });
  });
});
