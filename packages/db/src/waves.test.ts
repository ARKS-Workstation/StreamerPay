import { randomUUID } from 'node:crypto';

import { normalizeEmail } from '@sp/domain';
import { describe, expect, it } from 'vitest';

import { applyResendEvent, storeProviderEvent } from './provider-events';
import { createLeadWave } from './sequence';
import { asApp, seedCreator, useMigratedDatabase } from './test-helpers';
import {
  autoPauseWaves,
  getWave,
  leadsWaitingForWave,
  listWaves,
  nearestFreeWaveStart,
  scheduleWave,
  setWavePaused,
  unscheduleWave,
  WaveError,
  waveStatus,
  waveTime,
} from './waves';

const DAY = 86_400_000;

/**
 * Waves (plan 11.2, P21): scheduling 100 to 300 leads a week, a founder's pause and resume, and a
 * wave pausing itself on bounces past 3% or complaints past 0.1%, from injected Resend events.
 */
describe('lead waves (plan 11.2, P21)', () => {
  const db = useMigratedDatabase();
  const founder = async (name: string) => {
    const { userId } = await seedCreator(db.sql, name);
    await db.sql`INSERT INTO founders (user_id) VALUES (${userId})`;
    return userId;
  };
  let counter = 0;
  /** Imported leads, oldest first; `mxOk` false for unchecked ones. */
  const importLeads = async (
    count: number,
    options: { mxOk?: boolean; formDate?: string | null } = {},
  ) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      counter += 1;
      const email = `wave.lead.${counter}@example.com`;
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, form_date)
        VALUES (${email}, ${normalizeEmail(email)}, ${randomUUID()}, ${options.mxOk ?? true},
                ${options.formDate === undefined ? '2026-11-12' : options.formDate})
        RETURNING id
      `;
      ids.push(row?.id ?? '');
    }
    return ids;
  };
  /** Every waiting lead out of the way, so each test counts only its own. */
  const clearWaiting = async () => {
    const ids = await db.sql<{ id: string }[]>`
      SELECT id FROM leads WHERE status = 'imported' AND wave_id IS NULL
    `;
    if (ids.length > 0) {
      await db.sql.begin((tx) =>
        createLeadWave(tx, {
          startsAt: new Date('2020-01-01T00:00:00Z'),
          leadIds: ids.map((r) => r.id),
          createdBy: null,
          now: new Date('2020-01-01T00:00:00Z'),
        }),
      );
    }
  };
  /** Resend's ID for a lead's E1 or E2. */
  const emailId = (leadId: string, step: 1 | 2 = 1) => `re_e${step}_${leadId}`;
  /** A started wave of `count` leads, each sent E1. */
  const emailedWave = async (count: number, startsAt: Date) => {
    const ids = await importLeads(count);
    const wave = await db.sql.begin((tx) =>
      createLeadWave(tx, { startsAt, leadIds: ids, createdBy: null, now: startsAt }),
    );
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at, provider_id)
      SELECT email, id, 'sequence', 1, 'lead.e1', 'sequence:e1:' || id, ${startsAt}, 're_e1_' || id
      FROM leads WHERE id = ANY(${ids}::uuid[])
    `;
    await db.sql`UPDATE leads SET status = 'in_sequence' WHERE id = ANY(${ids}::uuid[])`;
    return { id: wave.id, leads: ids };
  };
  /** E2 for these leads: sent, or still on its way. */
  const sendE2 = async (leads: readonly string[], sentAt: Date | null) => {
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at, provider_id)
      SELECT email, id, 'sequence', 2, 'lead.e2', 'sequence:e2:' || id, ${sentAt}::timestamptz,
             CASE WHEN ${sentAt}::timestamptz IS NOT NULL THEN 're_e2_' || id END
      FROM leads WHERE id = ANY(${[...leads]}::uuid[])
    `;
  };
  /**
   * A Resend bounce or complaint for a lead, about their E1 or the email named, stored and applied
   * as the webhook and job do.
   */
  const resendEvent = async (
    leadId: string,
    reason: 'bounce' | 'complaint',
    about = emailId(leadId),
  ) => {
    const [lead] = await db.sql<{ email: string }[]>`SELECT email FROM leads WHERE id = ${leadId}`;
    const eventId = `evt_${reason}_${about}`;
    await storeProviderEvent(db.sql, {
      provider: 'resend',
      eventId,
      type: reason === 'bounce' ? 'email.bounced' : 'email.complained',
      payload: { to: [lead?.email] },
      now: new Date(),
    });
    await applyResendEvent(db.sql, eventId, () => ({
      reason,
      recipients: [lead?.email ?? ''],
      emailId: about,
    }));
  };
  const autoPause = (now: Date) => db.sql.begin((tx) => autoPauseWaves(tx, now));
  /** What a sign-up does to the lead it comes from (`linkLead`). */
  const joins = async (leadId: string, handle: string) => {
    const { creatorId } = await seedCreator(db.sql, handle);
    await db.sql`
      UPDATE leads SET status = 'signed_up', creator_id = ${creatorId} WHERE id = ${leadId}
    `;
  };
  const audit = (entity: string) =>
    db.sql<{ action: string; actor: string; reason: string }[]>`
      SELECT action, actor, reason FROM audit_log WHERE entity = ${entity} ORDER BY at, id
    `;

  it('schedules the leads waiting longest, checked ones first, audited', async () => {
    await clearWaiting();
    const f = await founder('wave_scheduler');
    const unchecked = await importLeads(30, { mxOk: false });
    const checked = await importLeads(110);
    expect(await leadsWaitingForWave(db.sql)).toBe(140);
    const now = new Date('2027-01-04T09:00:00Z');
    const wave = await scheduleWave(
      db.sql,
      { startsAt: new Date('2027-01-05T09:00:00Z'), size: 120 },
      { founderId: f, reason: 'First wave', now },
    );
    expect(wave).toMatchObject({ leads: 120, e1Sent: 0, remaining: 120, pausedAt: null });
    expect(waveStatus(wave, now)).toBe('scheduled');
    const inWave = await db.sql<{ id: string }[]>`SELECT id FROM leads WHERE wave_id = ${wave.id}`;
    const picked = new Set(inWave.map((r) => r.id));
    for (const id of checked) expect(picked.has(id)).toBe(true);
    expect(unchecked.filter((id) => picked.has(id))).toHaveLength(10);
    expect(await leadsWaitingForWave(db.sql)).toBe(20);
    expect(await audit(`lead_wave:${wave.id}`)).toEqual([
      { action: 'lead_wave.schedule', actor: `founder:${f}`, reason: 'First wave' },
    ]);
  });

  it('keeps waves weekly, sized 100 to 300, in the future, and from waiting leads', async () => {
    await clearWaiting();
    const f = await founder('wave_rules');
    const now = new Date('2027-02-01T09:00:00Z');
    const schedule = (startsAt: Date, size: number) =>
      scheduleWave(db.sql, { startsAt, size }, { founderId: f, reason: 'Rules', now });
    await expect(schedule(new Date('2027-02-10T09:00:00Z'), 100)).rejects.toMatchObject({
      code: 'none_waiting',
    });
    await importLeads(350);
    await expect(schedule(new Date('2027-02-10T09:00:00Z'), 99)).rejects.toMatchObject({
      code: 'size',
      message: 'A wave takes 100 to 300 leads.',
    });
    await expect(schedule(new Date('2027-02-10T09:00:00Z'), 301)).rejects.toMatchObject({
      code: 'size',
    });
    await expect(schedule(new Date('2027-01-31T09:00:00Z'), 100)).rejects.toMatchObject({
      code: 'in_past',
    });
    const first = await schedule(new Date('2027-02-10T09:00:00Z'), 300);
    expect(first.leads).toBe(300);
    await expect(schedule(new Date('2027-02-16T09:00:00Z'), 50)).rejects.toMatchObject({
      code: 'too_soon',
      message:
        'Waves are a week apart: the wave of Feb 10, 09:00 UTC is less than a week from that start. The nearest free start is Feb 17, 09:00 UTC.',
    });
    // The last 50 leads may go as a smaller wave, but only all of them.
    await expect(schedule(new Date('2027-02-17T09:00:00Z'), 40)).rejects.toMatchObject({
      code: 'size',
      message: 'This wave takes the 50 leads waiting.',
    });
    expect((await schedule(new Date('2027-02-17T09:00:00Z'), 50)).leads).toBe(50);
    expect(await leadsWaitingForWave(db.sql)).toBe(0);
    await expect(schedule(new Date('2027-03-01T09:00:00Z'), 1)).rejects.toBeInstanceOf(WaveError);
  });

  it('spaces waves a week from every other, at most 8 weeks ahead, and unschedules one not yet started', async () => {
    await clearWaiting();
    const f = await founder('wave_unscheduler');
    const now = new Date('2027-07-01T09:00:00Z');
    await importLeads(300);
    const schedule = (startsAt: Date, size: number) =>
      scheduleWave(db.sql, { startsAt, size }, { founderId: f, reason: 'Spacing', now });
    const later = await schedule(new Date('2027-07-20T09:00:00Z'), 100);
    // Less than a week before an existing wave is refused; a week before it is free.
    await expect(schedule(new Date('2027-07-15T09:00:00Z'), 100)).rejects.toMatchObject({
      code: 'too_soon',
      message:
        'Waves are a week apart: the wave of Jul 20, 09:00 UTC is less than a week from that start. The nearest free start is Jul 13, 09:00 UTC.',
    });
    const earlier = await schedule(new Date('2027-07-13T09:00:00Z'), 100);
    expect(earlier.leads).toBe(100);
    await expect(schedule(new Date('2027-08-27T09:00:00Z'), 100)).rejects.toMatchObject({
      code: 'too_far',
      message: 'A wave can start at most 8 weeks ahead, by Aug 26, 09:00 UTC.',
    });
    // A start in another year says its year, so a mistyped one shows.
    expect(waveTime(new Date('2028-07-20T09:00:00Z'), now)).toBe('Jul 20, 2028, 09:00 UTC');

    // Unscheduling: its leads go back to waiting, it stays as a record, and its week is free.
    expect(await leadsWaitingForWave(db.sql)).toBe(100);
    const gone = await unscheduleWave(db.sql, later.id, {
      founderId: f,
      reason: 'Wrong week',
      now,
    });
    expect(gone).toMatchObject({ leads: 0, cancelReason: 'Wrong week', cancelledBy: f });
    expect(waveStatus(gone, now)).toBe('unscheduled');
    expect(await leadsWaitingForWave(db.sql)).toBe(200);
    expect((await schedule(new Date('2027-07-21T09:00:00Z'), 100)).leads).toBe(100);
    await expect(
      unscheduleWave(db.sql, later.id, { founderId: f, reason: 'Again', now }),
    ).rejects.toMatchObject({ code: 'unscheduled' });
    await expect(
      setWavePaused(db.sql, later.id, true, { founderId: f, reason: 'Hold', now }),
    ).rejects.toMatchObject({ code: 'unscheduled' });
    expect(await audit(`lead_wave:${later.id}`)).toEqual([
      { action: 'lead_wave.schedule', actor: `founder:${f}`, reason: 'Spacing' },
      { action: 'lead_wave.unschedule', actor: `founder:${f}`, reason: 'Wrong week' },
    ]);
    // A wave that has sent is not unscheduled: it is paused instead.
    const { id: started } = await emailedWave(3, new Date('2027-06-20T09:00:00Z'));
    await expect(
      unscheduleWave(db.sql, started, { founderId: f, reason: 'Too late', now }),
    ).rejects.toMatchObject({
      code: 'started',
      message: 'This wave has started sending: pause it instead.',
    });
    // One paused before its start that sent nothing can still be unscheduled after it.
    const held = await schedule(new Date('2027-07-28T09:00:00Z'), 100);
    await setWavePaused(db.sql, held.id, true, { founderId: f, reason: 'Fix E1 first', now });
    const afterStart = new Date('2027-07-29T09:00:00Z');
    expect((await getWave(db.sql, held.id))?.unschedulable).toBe(true);
    expect(
      await unscheduleWave(db.sql, held.id, {
        founderId: f,
        reason: 'Next month instead',
        now: afterStart,
      }),
    ).toMatchObject({ leads: 0, pausedAt: null, cancelReason: 'Next month instead' });
    // The application cannot move a wave or rewrite who scheduled it.
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE lead_waves SET starts_at = now() WHERE id = ${earlier.id}`),
    ).rejects.toThrow(/permission denied/);
  });

  it('finds the free start nearest the one asked for, within the limit, or none', () => {
    const at = (day: number) => new Date(Date.UTC(2027, 6, day, 9));
    const starts = [at(10), at(20)];
    // Jul 15 clashes with both: Jul 3 and Jul 27 are each 12 days away; the later wins a tie.
    expect(nearestFreeWaveStart(starts, at(15), at(1), at(31))?.toISOString()).toBe(
      at(27).toISOString(),
    );
    expect(nearestFreeWaveStart(starts, at(18), at(1), at(31))?.toISOString()).toBe(
      at(27).toISOString(),
    );
    expect(nearestFreeWaveStart(starts, at(12), at(1), at(31))?.toISOString()).toBe(
      at(3).toISOString(),
    );
    // Never past the limit or before the start of the range.
    expect(nearestFreeWaveStart(starts, at(18), at(5), at(26))).toBeNull();
  });

  it('lets a founder pause and resume a wave, with a reason, audited', async () => {
    const f = await founder('wave_pauser');
    const { id } = await emailedWave(10, new Date('2027-03-01T09:00:00Z'));
    const now = new Date('2027-03-01T10:00:00Z');
    const paused = await setWavePaused(db.sql, id, true, {
      founderId: f,
      reason: 'Checking the list',
      now,
    });
    expect(paused).toMatchObject({ pauseReason: 'Checking the list', pausedBy: f });
    expect(waveStatus(paused, now)).toBe('paused');
    await expect(
      setWavePaused(db.sql, id, true, { founderId: f, reason: 'Again', now }),
    ).rejects.toMatchObject({ code: 'already_paused' });
    const resumed = await setWavePaused(db.sql, id, false, { founderId: f, reason: 'Fine', now });
    expect(resumed).toMatchObject({ pausedAt: null, pauseReason: null, pausedBy: null });
    expect(waveStatus(resumed, now)).toBe('sending');
    await expect(
      setWavePaused(db.sql, id, false, { founderId: f, reason: 'Again', now }),
    ).rejects.toMatchObject({ code: 'not_paused' });
    await expect(
      setWavePaused(db.sql, randomUUID(), true, { founderId: f, reason: 'No', now }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect((await audit(`lead_wave:${id}`)).map((a) => a.action)).toEqual([
      'lead_wave.pause',
      'lead_wave.resume',
    ]);
    // A pause is a founder's or the wave's own: never a reason without a time.
    await expect(db.sql`UPDATE lead_waves SET pause_reason = 'x' WHERE id = ${id}`).rejects.toThrow(
      /lead_waves_pause_reason/,
    );
  });

  it('pauses a wave itself once bounces pass 3% of the leads it emailed', async () => {
    const now = new Date('2027-04-01T12:00:00Z');
    const { id, leads } = await emailedWave(100, new Date('2027-04-01T09:00:00Z'));
    // Three bounces in 100 is 3%: not past the limit.
    for (const lead of leads.slice(0, 3)) await resendEvent(lead, 'bounce');
    expect(await db.sql.begin((tx) => autoPauseWaves(tx, now))).toEqual([]);
    expect((await getWave(db.sql, id))?.bounces).toBe(3);
    // The fourth passes it: the wave pauses, says why, and the job's audit row records it.
    await resendEvent(leads[3] ?? '', 'bounce');
    const paused = await db.sql.begin((tx) => autoPauseWaves(tx, now));
    expect(paused).toEqual([
      {
        waveId: id,
        startsAt: new Date('2027-04-01T09:00:00Z'),
        reason: 'Paused itself: 4 bounces from 100 leads emailed (4.0%), above 3%.',
      },
    ]);
    expect(await getWave(db.sql, id)).toMatchObject({ bounces: 4, pausedBy: null });
    expect(await audit(`lead_wave:${id}`)).toEqual([
      {
        action: 'lead_wave.auto_pause',
        actor: 'system:sequence-tick',
        reason: 'Paused itself: 4 bounces from 100 leads emailed (4.0%), above 3%.',
      },
    ]);
    // A paused wave is not paused again.
    expect(await db.sql.begin((tx) => autoPauseWaves(tx, now))).toEqual([]);
    // A founder resumes it, having seen the four: it runs on until a new bounce.
    const f = await founder('wave_resumer');
    const resumed = await setWavePaused(db.sql, id, false, {
      founderId: f,
      reason: 'Four bad addresses, removed',
      now,
    });
    expect(resumed).toMatchObject({ pausedAt: null, acknowledgedBounces: 4 });
    expect(await db.sql.begin((tx) => autoPauseWaves(tx, now))).toEqual([]);
    await resendEvent(leads[4] ?? '', 'bounce');
    expect(await db.sql.begin((tx) => autoPauseWaves(tx, now))).toEqual([
      expect.objectContaining({
        waveId: id,
        reason: 'Paused itself: 5 bounces from 100 leads emailed (5.0%), above 3%.',
      }),
    ]);
  });

  it('pauses a wave itself once complaints pass 0.1%, which one complaint in 100 does', async () => {
    const now = new Date('2027-05-01T12:00:00Z');
    const { id, leads } = await emailedWave(100, new Date('2027-05-01T09:00:00Z'));
    expect(await db.sql.begin((tx) => autoPauseWaves(tx, now))).toEqual([]);
    await resendEvent(leads[0] ?? '', 'complaint');
    expect(await db.sql.begin((tx) => autoPauseWaves(tx, now))).toEqual([
      expect.objectContaining({
        waveId: id,
        reason: 'Paused itself: 1 complaint from 100 leads emailed (1.0%), above 0.1%.',
      }),
    ]);
    expect(await getWave(db.sql, id)).toMatchObject({ complaints: 1 });
  });

  it('counts a complaint about its emails, whatever the lead has become since', async () => {
    const now = new Date('2027-08-02T12:00:00Z');
    const { id, leads } = await emailedWave(100, new Date('2027-08-02T09:00:00Z'));
    const f = await founder('wave_since');
    const [joined = '', closed = '', left = ''] = leads;
    await joins(joined, 'wave_joined');
    await db.sql`UPDATE leads SET status = 'not_a_streamer' WHERE id = ${closed}`;
    await db.sql`UPDATE leads SET status = 'unsubscribed' WHERE id = ${left}`;
    for (const [index, lead] of [joined, closed, left].entries()) {
      await resendEvent(lead, 'complaint');
      expect((await getWave(db.sql, id))?.complaints).toBe(index + 1);
      expect((await autoPause(now)).map((p) => p.waveId)).toEqual([id]);
      await setWavePaused(db.sql, id, false, { founderId: f, reason: 'Read it', now });
    }
    // The same person's second complaint is no new one, and neither is a repeat of the event.
    await sendE2([joined], now);
    await resendEvent(joined, 'complaint', emailId(joined, 2));
    await resendEvent(joined, 'complaint');
    expect(await autoPause(now)).toEqual([]);
    expect(await getWave(db.sql, id)).toMatchObject({ complaints: 3, acknowledgedComplaints: 3 });
  });

  it('pauses on the next complaint after one a founder has seen, even if that person has joined', async () => {
    const now = new Date('2027-08-09T12:00:00Z');
    const { id, leads } = await emailedWave(100, new Date('2027-08-09T09:00:00Z'));
    const f = await founder('wave_seen');
    const [first = '', second = ''] = leads;
    await resendEvent(first, 'complaint');
    expect(await autoPause(now)).toHaveLength(1);
    await setWavePaused(db.sql, id, false, { founderId: f, reason: 'One complaint', now });
    await joins(first, 'wave_seen_joined');
    expect(await autoPause(now)).toEqual([]);
    await resendEvent(second, 'complaint');
    expect(await autoPause(now)).toEqual([
      expect.objectContaining({
        waveId: id,
        reason: 'Paused itself: 2 complaints from 100 leads emailed (2.0%), above 0.1%.',
      }),
    ]);
  });

  it('leaves out a bounce or complaint about another email to the same lead', async () => {
    const now = new Date('2027-08-16T12:00:00Z');
    const { id, leads } = await emailedWave(100, new Date('2027-08-16T09:00:00Z'));
    const [lead = ''] = leads;
    // The playtest's email goes out later and is no part of the wave (E3, 11.2).
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at, provider_id)
      SELECT email, id, 'sequence', 3, 'lead.e3', 'sequence:e3:' || id, ${now}, 're_e3_' || id
      FROM leads WHERE id = ${lead}
    `;
    await resendEvent(lead, 'complaint', `re_e3_${lead}`);
    await resendEvent(lead, 'bounce', `re_receipt_${lead}`);
    const [row] = await db.sql<{ status: string }[]>`SELECT status FROM leads WHERE id = ${lead}`;
    expect(row?.status).toBe('complained');
    expect(await getWave(db.sql, id)).toMatchObject({ bounces: 0, complaints: 0 });
    expect(await autoPause(now)).toEqual([]);
  });

  it('counts an event that came before the send recorded the ID of its email', async () => {
    const now = new Date('2027-08-23T12:00:00Z');
    const { id } = await emailedWave(9, new Date('2027-08-23T09:00:00Z'));
    const [lead = ''] = await importLeads(1);
    await db.sql`UPDATE leads SET wave_id = ${id} WHERE id = ${lead}`;
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at)
      SELECT email, id, 'sequence', 1, 'lead.e1', 'sequence:e1:' || id, ${now}
      FROM leads WHERE id = ${lead}
    `;
    await resendEvent(lead, 'bounce');
    expect((await getWave(db.sql, id))?.bounces).toBe(0);
    await db.sql`UPDATE messages SET provider_id = ${emailId(lead)} WHERE lead_id = ${lead}`;
    expect((await getWave(db.sql, id))?.bounces).toBe(1);
    expect((await autoPause(now)).map((p) => p.waveId)).toEqual([id]);
  });

  it('pauses once it is done, too, while its leads may still get E3', async () => {
    const now = new Date('2027-08-30T12:00:00Z');
    const { id: done, leads } = await emailedWave(100, new Date('2027-08-26T09:00:00Z'));
    const [first = '', second = '', third = ''] = leads;
    await sendE2(leads, now);
    const wave = await getWave(db.sql, done);
    expect(wave).toMatchObject({ complaints: 0, remaining: 0, waitForNews: 100 });
    expect(wave && waveStatus(wave, now)).toBe('done');
    expect(await autoPause(now)).toEqual([]);
    await resendEvent(first, 'complaint', emailId(first, 2));
    expect((await autoPause(now)).map((p) => p.waveId)).toEqual([done]);
    const f = await founder('wave_done');
    await setWavePaused(db.sql, done, false, { founderId: f, reason: 'One complaint', now });

    // With E3 it is over: sent, refused for good, or for whoever has joined.
    await joins(second, 'wave_done_joined');
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at, cancelled_at, cancel_reason)
      SELECT email, id, 'sequence', 3, 'lead.e3', 'sequence:e3:' || id,
             CASE WHEN id <> ${third} THEN ${now}::timestamptz END,
             CASE WHEN id = ${third} THEN ${now}::timestamptz END,
             CASE WHEN id = ${third} THEN 'paused' END
      FROM leads WHERE wave_id = ${done} AND id <> ALL (${[first, second]}::uuid[])
    `;
    // One that was held back goes later.
    expect(await getWave(db.sql, done)).toMatchObject({ remaining: 0, waitForNews: 1 });
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            created_at, cancelled_at, cancel_reason)
      SELECT recipient, lead_id, kind, sequence_step, template_id, idempotency_key || ':2',
             created_at + interval '1 day', ${now}, 'opted_out'
      FROM messages WHERE lead_id = ${third} AND sequence_step = 3
    `;
    expect(await getWave(db.sql, done)).toMatchObject({ remaining: 0, waitForNews: 0 });
    await resendEvent(third, 'complaint', emailId(third, 2));
    expect(await autoPause(now)).toEqual([]);
  });

  it('pauses while its last emails are on their way', async () => {
    const now = new Date('2027-08-30T12:00:00Z');
    // The last E2 of this one is queued: a pause still holds it back.
    const { id: last, leads: others } = await emailedWave(100, new Date('2027-08-26T09:00:00Z'));
    await sendE2(others.slice(1), now);
    await sendE2(others.slice(0, 1), null);
    const sending = await getWave(db.sql, last);
    expect(sending && waveStatus(sending, now)).toBe('sending');
    await resendEvent(others[1] ?? '', 'complaint', emailId(others[1] ?? '', 2));
    expect((await autoPause(now)).map((p) => p.waveId)).toEqual([last]);
  });

  it('leaves waves that have not started, or emailed no one, alone', async () => {
    const now = new Date('2027-06-01T09:00:00Z');
    const ids = await importLeads(5);
    const wave = await db.sql.begin((tx) =>
      createLeadWave(tx, {
        startsAt: new Date(now.getTime() + DAY),
        leadIds: ids,
        createdBy: null,
        now,
      }),
    );
    // Bounced before any email of the wave (another email of ours went there): not this wave's.
    for (const id of ids) await resendEvent(id, 'bounce', `re_other_${id}`);
    const later = new Date(now.getTime() + 2 * DAY);
    expect(
      (await db.sql.begin((tx) => autoPauseWaves(tx, later))).filter((p) => p.waveId === wave.id),
    ).toEqual([]);
    expect((await listWaves(db.sql)).find((w) => w.id === wave.id)).toMatchObject({
      leads: 5,
      e1Sent: 0,
      bounces: 0,
      remaining: 0,
    });
  });
});
