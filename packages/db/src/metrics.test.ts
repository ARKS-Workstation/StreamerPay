import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { engagementByWeek, postingByMonth } from './metrics';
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
});
