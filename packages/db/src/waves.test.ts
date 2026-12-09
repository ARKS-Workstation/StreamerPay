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
  /** A started wave of `count` leads, each sent E1. */
  const emailedWave = async (count: number, startsAt: Date) => {
    const ids = await importLeads(count);
    const wave = await db.sql.begin((tx) =>
      createLeadWave(tx, { startsAt, leadIds: ids, createdBy: null, now: startsAt }),
    );
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at)
      SELECT email, id, 'sequence', 1, 'lead.e1', 'sequence:e1:' || id, ${startsAt}
      FROM leads WHERE id = ANY(${ids}::uuid[])
    `;
    await db.sql`UPDATE leads SET status = 'in_sequence' WHERE id = ANY(${ids}::uuid[])`;
    return { id: wave.id, leads: ids };
  };
  /** A Resend bounce or complaint for a lead, stored and applied as the webhook and job do. */
  const resendEvent = async (leadId: string, reason: 'bounce' | 'complaint') => {
    const [lead] = await db.sql<{ email: string }[]>`SELECT email FROM leads WHERE id = ${leadId}`;
    const eventId = `evt_${reason}_${leadId.replace(/-/g, '')}`;
    await storeProviderEvent(db.sql, {
      provider: 'resend',
      eventId,
      type: reason === 'bounce' ? 'email.bounced' : 'email.complained',
      payload: { to: [lead?.email] },
      now: new Date(),
    });
    await applyResendEvent(db.sql, eventId, () => ({ reason, recipients: [lead?.email ?? ''] }));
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
    // Bounced before any email of ours (an address suppressed by another send): not this wave's.
    for (const id of ids) await resendEvent(id, 'bounce');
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
