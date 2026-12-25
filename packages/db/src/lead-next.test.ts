import { randomUUID } from 'node:crypto';

import { E2_AFTER_E1_DAYS, E3_AFTER_E2_DAYS, E3_NEEDS_DAYS_LEFT } from '@sp/config';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { playtestForLeads } from './playtest-mail';
import type { MessageCancelReason } from './schema/messages';
import {
  createLeadWave,
  dueSequenceLeads,
  leadNextStep,
  SEQUENCE_STEP_ATTEMPTS,
  type LeadNext,
} from './sequence';
import { saveEmailPreferences, unsubscribeAddress } from './suppressions';
import { setSwitch } from './switches';
import { seedCreator, useMigratedDatabase } from './test-helpers';
import { setWavePaused } from './waves';

/**
 * What a lead's page says comes next (plan 11.2, 14.2), as the app's role: beside each answer
 * stands what the sequence job would queue for the lead at that moment.
 */
describe('what a lead gets next', () => {
  const db = useMigratedDatabase();
  const NOW = new Date('2027-01-12T09:00:00Z');
  const days = (count: number) => new Date(NOW.getTime() + count * 86_400_000);
  let app: postgres.Sql;
  let founderId = '';
  let leadId = '';
  let email = '';
  let n = 0;

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await seedCreator(db.sql, 'ada'));
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    n += 1;
    email = `lead${n}@streams.example`;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
      VALUES (${email}, ${email}, ${randomUUID()}, true) RETURNING id
    `;
    leadId = row?.id ?? '';
    await db.sql`UPDATE games SET status = 'announced', playtest_told_at = NULL`;
  });

  const wave = (startsAt: Date) =>
    app.begin((tx) =>
      createLeadWave(tx, { startsAt, leadIds: [leadId], createdBy: null, now: days(-9) }),
    );
  /** An email of the sequence: waiting, sent at a time, or cancelled for a reason. */
  const tried = async (step: 1 | 2 | 3, came: Date | MessageCancelReason | null) => {
    const sentAt = came instanceof Date ? came : null;
    const because = came instanceof Date ? null : came;
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at, cancelled_at, cancel_reason)
      VALUES (${email}, ${leadId}, 'sequence', ${step}, ${`lead.e${step}`}, ${`test:${randomUUID()}`},
              ${sentAt}, ${because ? NOW : null}, ${because})
    `;
    await db.sql`UPDATE leads SET status = 'in_sequence' WHERE id = ${leadId} AND status = 'imported'`;
  };
  /** What the page says, and the steps that the job would queue. */
  const next = async (): Promise<[LeadNext | null, number[]]> => {
    const queued = await app.begin(async (tx) => {
      const steps: number[] = [];
      const news = await playtestForLeads(tx, { now: NOW, daysLeft: E3_NEEDS_DAYS_LEFT });
      for (const step of news ? ([1, 2, 3] as const) : ([1, 2] as const)) {
        const due = await dueSequenceLeads(tx, step, {
          ...{ now: NOW, maxAttempts: SEQUENCE_STEP_ATTEMPTS },
          ...{ e2AfterE1Days: E2_AFTER_E1_DAYS, e3AfterE2Days: E3_AFTER_E2_DAYS },
          ...{ limit: 100, withFormDate: false },
        });
        if (due.some((one) => one.leadId === leadId)) steps.push(step);
      }
      return steps;
    });
    return [await leadNextStep(app, leadId, NOW), queued];
  };

  it('is a wave, and E1 on its first day', async () => {
    expect(await next()).toEqual([{ state: 'no_wave' }, []]);
    await wave(days(3));
    expect(await next()).toEqual([{ state: 'due', step: 1, at: days(3), held: null }, []]);
    expect(await leadNextStep(app, randomUUID(), NOW)).toBeNull();
  });

  it('is E1 at once when its day has come, E2 four days after E1, then E3', async () => {
    await wave(days(-1));
    expect(await next()).toEqual([{ state: 'due', step: 1, at: days(-1), held: null }, [1]]);
    await tried(1, null);
    expect(await next()).toEqual([{ state: 'queued', step: 1, held: null }, []]);
    await db.sql`UPDATE messages SET sent_at = ${days(-3)} WHERE lead_id = ${leadId}`;
    expect(await next()).toEqual([{ state: 'due', step: 2, at: days(1), held: null }, []]);
    await tried(2, null);
    expect(await next()).toEqual([{ state: 'queued', step: 2, held: null }, []]);
    await db.sql`UPDATE messages SET sent_at = ${NOW} WHERE lead_id = ${leadId} AND sent_at IS NULL`;
    expect(await next()).toEqual([{ state: 'waits_for_e3' }, []]);
    await tried(3, null);
    expect(await next()).toEqual([{ state: 'queued', step: 3, held: null }, []]);
    await db.sql`UPDATE messages SET sent_at = ${NOW} WHERE lead_id = ${leadId} AND sent_at IS NULL`;
    expect(await next()).toEqual([{ state: 'finished' }, []]);
  });

  /** A playtest that runs until `endsAt`, and since when we tell people of it. */
  const playtest = (toldAt: Date | null, endsAt = days(20)) => db.sql`
    UPDATE games SET status = 'playtest', playtest_ends_at = ${endsAt}, playtest_told_at = ${toldAt}
    WHERE slug = 'cozy'
  `;

  it('is E3 once we tell people of a playtest, unless that is nearly over', async () => {
    await wave(days(-20));
    await tried(1, days(-20));
    await tried(2, days(-9));
    await playtest(null);
    expect(await next()).toEqual([{ state: 'waits_for_e3' }, []]);
    await playtest(days(-1));
    expect(await next()).toEqual([{ state: 'due', step: 3, at: days(-1), held: null }, [3]]);
    // Theirs waits for better news.
    await playtest(days(-1), days(3));
    expect(await next()).toEqual([{ state: 'waits_for_e3' }, []]);
    await playtest(days(-1));
    await tried(3, null);
    await db.sql`
      INSERT INTO playtest_mails (message_id, game_id)
      SELECT m.id, g.id FROM messages m, games g
      WHERE m.lead_id = ${leadId} AND m.sequence_step = 3 AND g.slug = 'cozy'
    `;
    expect(await next()).toEqual([{ state: 'queued', step: 3, held: null }, []]);
    await playtest(days(-1), NOW);
    expect(await next()).toEqual([{ state: 'queued', step: 3, held: 'news' }, []]);
  });

  it('is E3 four days after E2 at the earliest', async () => {
    await wave(days(-20));
    await tried(1, days(-20));
    await tried(2, days(-3));
    await playtest(days(-1));
    expect(await next()).toEqual([{ state: 'due', step: 3, at: days(1), held: null }, []]);
  });

  it('is the same step again after a refusal or a pause, up to the third refusal', async () => {
    await wave(days(-8));
    await tried(1, days(-8));
    await tried(2, 'paused');
    await tried(2, 'refused');
    await tried(2, 'refused');
    const due = { state: 'due', step: 2, at: days(-4), held: null };
    expect(await next()).toEqual([due, [2]]);
    await tried(2, 'refused');
    expect(await next()).toEqual([{ state: 'failed', step: 2 }, []]);
  });

  it('is nothing after an email that may have gone, or that we gave up', async () => {
    await wave(days(-8));
    await tried(1, 'send_failed');
    expect(await next()).toEqual([{ state: 'failed', step: 1 }, []]);
  });

  it('waits for the switch, for a paused wave, and for a reply that nobody has settled', async () => {
    const { id } = await wave(days(-1));
    const due = (held: string) => ({ state: 'due', step: 1, at: days(-1), held });
    await db.sql`
      INSERT INTO inbound_replies (sender, lead_id, provider_message_id, body_encrypted,
                                   body_key_version)
      VALUES (${email}, ${leadId}, ${`test:${randomUUID()}`}, ${Buffer.alloc(29)}, 1)
    `;
    expect(await next()).toEqual([due('reply'), []]);
    await setWavePaused(app, id, true, { founderId, reason: 'A look first', now: NOW });
    expect(await next()).toEqual([due('wave'), []]);
    const flip = (on: boolean) =>
      setSwitch(app, 'lead_waves', on, { founderId, reason: 'Test', now: NOW });
    await flip(false);
    expect((await next())[0]).toEqual(due('switch'));
    await flip(true);
  });

  it('is nothing for whoever stopped: by any way, with what stopped it', async () => {
    await wave(days(-1));
    await saveEmailPreferences(app, email, { lead_mail: false }, NOW);
    // The job queues it, and the send job then cancels it.
    expect(await next()).toEqual([{ state: 'opted_out' }, [1]]);
    await unsubscribeAddress(app, email, { source: 'test', now: NOW });
    expect(await next()).toEqual([{ state: 'stopped', why: 'unsubscribed' }, []]);
    await db.sql`DELETE FROM suppressions WHERE email_normalized = ${email}`;
    for (const status of ['engaged', 'not_a_streamer', 'complained']) {
      await db.sql`UPDATE leads SET status = ${status} WHERE id = ${leadId}`;
      expect(await next()).toEqual([{ state: 'stopped', why: status }, []]);
    }
  });

  // Last: it changes this database for good.
  it('is nothing for a status that only a newer version of us knows', async () => {
    await wave(days(-1));
    await db.sql`
      CREATE OR REPLACE FUNCTION lead_sequence_stop(lead uuid) RETURNS text
      LANGUAGE sql STABLE AS $$ SELECT 'asked_to_wait' $$
    `;
    expect(await next()).toEqual([{ state: 'stopped', why: 'suppressed' }, []]);
  });
});
