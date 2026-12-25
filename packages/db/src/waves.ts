import { WAVE_AHEAD_DAYS, WAVE_EVERY_DAYS, WAVE_PAUSE_BPS, WAVE_SIZE } from '@sp/config';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import { createLeadWave, SEQUENCE_STEP_ATTEMPTS } from './sequence';

/**
 * Waves (plan 11.2, P21): a founder schedules weekly waves of 100 to 300 leads; a wave pauses
 * itself when its bounces pass 3% or its complaints pass 0.1% of the leads it has emailed, and a
 * founder can pause or resume one, or unschedule one that has not started. A lead's bounce or
 * complaint is the wave's when it is about the wave's own email to them (`email_harm`), whatever
 * the lead has become since. Every change is audited.
 */

/** A wave as the console shows it. */
export interface Wave {
  id: string;
  startsAt: Date;
  createdAt: Date;
  /** Leads in it. */
  leads: number;
  /** Leads that have been sent E1, and E2. */
  e1Sent: number;
  e2Sent: number;
  /** Leads whose E1 or E2 bounced, or who complained about one of the two. */
  bounces: number;
  complaints: number;
  /** Leads the sequence may still email (no stop, a step still to go out and tries left). */
  remaining: number;
  /** Leads who had E1 and E2, and get E3 with the next news: a playtest or a launch. */
  waitForNews: number;
  pausedAt: Date | null;
  pauseReason: string | null;
  /** The founder who paused it, and their address; null when it paused itself or runs. */
  pausedBy: string | null;
  pausedByEmail: string | null;
  /** The bounces and complaints a founder saw when last resuming it. */
  acknowledgedBounces: number;
  acknowledgedComplaints: number;
  /** Unscheduled before it started, by whom (and their address) and why. */
  cancelledAt: Date | null;
  cancelReason: string | null;
  cancelledBy: string | null;
  cancelledByEmail: string | null;
  /** Nothing of it has been queued or sent yet, so it can still be unscheduled. */
  unschedulable: boolean;
}

export type WaveStatus = 'scheduled' | 'sending' | 'paused' | 'done' | 'unscheduled';

/** A wave's state: unscheduled or paused first, then not started yet, then sending or done. */
export function waveStatus(wave: Wave, now: Date): WaveStatus {
  if (wave.cancelledAt) return 'unscheduled';
  if (wave.pausedAt) return 'paused';
  if (wave.startsAt.getTime() > now.getTime()) return 'scheduled';
  return wave.remaining > 0 ? 'sending' : 'done';
}

type Sql = postgres.Sql | postgres.TransactionSql;

/** Every wave with its counts, `ids` or all of them, latest first. */
async function selectWaves(sql: Sql, ids: readonly string[] | null): Promise<Wave[]> {
  return sql<Wave[]>`
    SELECT w.id, w.starts_at AS "startsAt", w.created_at AS "createdAt",
           w.paused_at AS "pausedAt", w.pause_reason AS "pauseReason", w.paused_by AS "pausedBy",
           pu.email AS "pausedByEmail",
           w.acknowledged_bounces AS "acknowledgedBounces",
           w.acknowledged_complaints AS "acknowledgedComplaints",
           w.cancelled_at AS "cancelledAt", w.cancel_reason AS "cancelReason",
           w.cancelled_by AS "cancelledBy", cu.email AS "cancelledByEmail",
           count(l.id)::int AS leads,
           count(l.id) FILTER (WHERE s.e1_sent)::int AS "e1Sent",
           count(l.id) FILTER (WHERE s.e2_sent)::int AS "e2Sent",
           count(l.id) FILTER (WHERE s.bounced)::int AS bounces,
           count(l.id) FILTER (WHERE s.complained)::int AS complaints,
           count(l.id) FILTER (
             WHERE lead_sequence_stop(l.id) IS NULL AND NOT s.e2_over AND NOT s.e1_ended
               AND s.e1_refused < ${SEQUENCE_STEP_ATTEMPTS}
               AND s.e2_refused < ${SEQUENCE_STEP_ATTEMPTS}
           )::int AS remaining,
           count(l.id) FILTER (
             WHERE lead_sequence_stop(l.id) IS NULL AND s.e2_sent AND NOT s.e3_over
               AND s.e3_refused < ${SEQUENCE_STEP_ATTEMPTS}
           )::int AS "waitForNews",
           w.cancelled_at IS NULL AND NOT coalesce(bool_or(s.any_message), false) AS unschedulable
    FROM lead_waves w
    LEFT JOIN users pu ON pu.id = w.paused_by
    LEFT JOIN users cu ON cu.id = w.cancelled_by
    LEFT JOIN leads l ON l.wave_id = w.id
    LEFT JOIN LATERAL (
      SELECT
        count(*) > 0 AS any_message,
        coalesce(bool_or(m.sequence_step = 1 AND m.sent_at IS NOT NULL), false) AS e1_sent,
        coalesce(bool_or(m.sequence_step = 2 AND m.sent_at IS NOT NULL), false) AS e2_sent,
        -- About the wave's own emails, E1 and E2, and no other the lead ever got from us.
        coalesce(bool_or(m.sequence_step IN (1, 2) AND EXISTS (
          SELECT 1 FROM email_harm h WHERE h.provider_id = m.provider_id AND h.reason = 'bounce'
        )), false) AS bounced,
        coalesce(bool_or(m.sequence_step IN (1, 2) AND EXISTS (
          SELECT 1 FROM email_harm h WHERE h.provider_id = m.provider_id AND h.reason = 'complaint'
        )), false) AS complained,
        -- E2 was sent, or ended without being sent; while it is on its way, the wave still sends.
        coalesce(bool_or(m.sequence_step = 2 AND (m.sent_at IS NOT NULL
          OR m.cancel_reason NOT IN ('refused', 'paused'))), false) AS e2_over,
        -- E1 ended without being sent, so E2 never follows.
        coalesce(bool_or(m.sequence_step = 1 AND m.sent_at IS NULL AND m.cancel_reason IS NOT NULL
          AND m.cancel_reason NOT IN ('refused', 'paused')), false) AS e1_ended,
        count(*) FILTER (WHERE m.sequence_step = 1 AND m.cancel_reason = 'refused') AS e1_refused,
        count(*) FILTER (WHERE m.sequence_step = 2 AND m.cancel_reason = 'refused') AS e2_refused,
        coalesce(bool_or(m.sequence_step = 3 AND (m.sent_at IS NOT NULL
          OR m.cancel_reason NOT IN ('refused', 'paused'))), false) AS e3_over,
        count(*) FILTER (WHERE m.sequence_step = 3 AND m.cancel_reason = 'refused') AS e3_refused
      FROM messages m WHERE m.lead_id = l.id
    ) s ON true
    WHERE ${ids === null} OR w.id = ANY(${ids ?? []}::uuid[])
    GROUP BY w.id, pu.email, cu.email
    ORDER BY w.starts_at DESC, w.id DESC
  `;
}

export function listWaves(sql: Sql): Promise<Wave[]> {
  return selectWaves(sql, null);
}

export async function getWave(sql: Sql, id: string): Promise<Wave | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const [wave] = await selectWaves(sql, [id]);
  return wave ?? null;
}

/** Imported leads that can still join a wave: in none yet, and nothing has stopped them. */
const WAITING = (sql: Sql) => sql`
  FROM leads l
  WHERE l.status = 'imported' AND l.wave_id IS NULL AND lead_sequence_stop(l.id) IS NULL
`;

/** How many leads are waiting for a wave. */
export async function leadsWaitingForWave(sql: Sql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`SELECT count(*)::int AS count ${WAITING(sql)}`;
  return row?.count ?? 0;
}

export type WaveErrorCode =
  | 'not_found'
  | 'none_waiting'
  | 'size'
  | 'in_past'
  | 'too_far'
  | 'too_soon'
  | 'already_paused'
  | 'not_paused'
  | 'unscheduled'
  | 'started';

export class WaveError extends Error {
  constructor(
    readonly code: WaveErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WaveError';
  }
}

const DAY_MS = 86_400_000;

/**
 * A start as the console's messages say it: "Dec 21, 09:00 UTC", with the year when it is not
 * the year of `now` ("Dec 21, 2027, 09:00 UTC"), so a mistyped year shows.
 */
export function waveTime(at: Date, now: Date = new Date()): string {
  const date = at.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(at.getUTCFullYear() === now.getUTCFullYear() ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  });
  const time = at.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  });
  return `${date}, ${time} UTC`;
}

/**
 * The first start at or after `from` that is a week or more from every start in `starts` (waves
 * are a week apart, P21).
 */
export function nextFreeWaveStart(starts: readonly Date[], from: Date): Date {
  let at = from.getTime();
  for (;;) {
    const clash = starts.find((s) => Math.abs(s.getTime() - at) < WAVE_EVERY_DAYS * DAY_MS);
    if (!clash) return new Date(at);
    at = clash.getTime() + WAVE_EVERY_DAYS * DAY_MS;
  }
}

/**
 * The free start nearest `at` within [`from`, `to`] (a week or more from every start in
 * `starts`), searching both later and earlier; null when no week in that range is free.
 */
export function nearestFreeWaveStart(
  starts: readonly Date[],
  at: Date,
  from: Date,
  to: Date,
): Date | null {
  const week = WAVE_EVERY_DAYS * DAY_MS;
  const free = (t: number) => starts.every((s) => Math.abs(s.getTime() - t) >= week);
  const later = nextFreeWaveStart(starts, new Date(Math.max(at.getTime(), from.getTime())));
  let earlier: number | null = Math.min(at.getTime(), to.getTime());
  while (earlier !== null && !free(earlier)) {
    const clash = starts.find((s) => Math.abs(s.getTime() - (earlier ?? 0)) < week);
    earlier = clash ? clash.getTime() - week : null;
    if (earlier !== null && earlier < from.getTime()) earlier = null;
  }
  const options = [
    ...(later.getTime() <= to.getTime() ? [later.getTime()] : []),
    ...(earlier !== null ? [earlier] : []),
  ].sort((a, b) => Math.abs(a - at.getTime()) - Math.abs(b - at.getTime()));
  return options[0] === undefined ? null : new Date(options[0]);
}

/** The starts of the waves that count for the weekly spacing: all but unscheduled ones. */
export async function waveStarts(sql: Sql): Promise<Date[]> {
  const rows = await sql<{ startsAt: Date }[]>`
    SELECT starts_at AS "startsAt" FROM lead_waves WHERE cancelled_at IS NULL ORDER BY starts_at
  `;
  return rows.map((row) => row.startsAt);
}

/** The sizes a wave may have now: 100 to 300, or fewer when fewer leads are waiting. */
export function waveSizeRange(waiting: number): { min: number; max: number } {
  return { min: Math.min(WAVE_SIZE.min, waiting), max: Math.min(WAVE_SIZE.max, waiting) };
}

export interface WaveChange {
  founderId: string;
  reason: string;
  now?: Date;
}

/**
 * Schedules a wave of `size` leads starting at `startsAt`, audited: the leads waiting longest
 * that passed the mail check first, then by form date. Waves are a week apart: a start less than
 * a week from another wave's is refused, as is one more than WAVE_AHEAD_DAYS ahead. Concurrent
 * schedulers take turns, so two never pick the same week.
 */
export async function scheduleWave(
  sql: postgres.Sql,
  input: { startsAt: Date; size: number },
  change: WaveChange,
): Promise<Wave> {
  const now = change.now ?? new Date();
  const id = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('lead_waves:schedule'))`;
    if (input.startsAt.getTime() < now.getTime() - 60_000) {
      throw new WaveError('in_past', 'A wave cannot start in the past.');
    }
    if (input.startsAt.getTime() > now.getTime() + WAVE_AHEAD_DAYS * DAY_MS) {
      throw new WaveError(
        'too_far',
        `A wave can start at most ${WAVE_AHEAD_DAYS / 7} weeks ahead, by ${waveTime(new Date(now.getTime() + WAVE_AHEAD_DAYS * DAY_MS), now)}.`,
      );
    }
    const starts = await waveStarts(tx);
    const clash = starts.find(
      (s) => Math.abs(s.getTime() - input.startsAt.getTime()) < WAVE_EVERY_DAYS * DAY_MS,
    );
    if (clash) {
      const nearest = nearestFreeWaveStart(
        starts,
        input.startsAt,
        now,
        new Date(now.getTime() + WAVE_AHEAD_DAYS * DAY_MS),
      );
      throw new WaveError(
        'too_soon',
        `Waves are a week apart: the wave of ${waveTime(clash, now)} is less than a week from that start. ${
          nearest
            ? `The nearest free start is ${waveTime(nearest, now)}.`
            : `No week is free in the next ${WAVE_AHEAD_DAYS / 7} weeks.`
        }`,
      );
    }
    const [waiting] = await tx<{ count: number }[]>`SELECT count(*)::int AS count ${WAITING(tx)}`;
    const range = waveSizeRange(waiting?.count ?? 0);
    if (range.max === 0) throw new WaveError('none_waiting', 'No leads are waiting for a wave.');
    if (!Number.isInteger(input.size) || input.size < range.min || input.size > range.max) {
      throw new WaveError(
        'size',
        range.min === range.max
          ? `This wave takes the ${range.max} leads waiting.`
          : `A wave takes ${range.min} to ${range.max} leads.`,
      );
    }
    const picked = await tx<{ id: string }[]>`
      SELECT l.id ${WAITING(tx)}
      ORDER BY l.mx_ok DESC, l.form_date NULLS LAST, l.created_at, l.id
      LIMIT ${input.size}
      FOR UPDATE OF l SKIP LOCKED
    `;
    const wave = await createLeadWave(tx, {
      startsAt: input.startsAt,
      leadIds: picked.map((row) => row.id),
      createdBy: change.founderId,
      now,
    });
    await writeAudit(
      tx,
      {
        actor: `founder:${change.founderId}`,
        action: 'lead_wave.schedule',
        entity: `lead_wave:${wave.id}`,
        before: null,
        after: { startsAt: input.startsAt.toISOString(), leads: wave.leadIds.length },
        reason: change.reason,
      },
      now,
    );
    return wave.id;
  });
  const wave = await getWave(sql, id);
  if (!wave) throw new WaveError('not_found', 'There is no such wave.');
  return wave;
}

/** Pauses (`paused: true`) or resumes a wave as a founder, with a reason, audited. */
export async function setWavePaused(
  sql: postgres.Sql,
  id: string,
  paused: boolean,
  change: WaveChange,
): Promise<Wave> {
  const now = change.now ?? new Date();
  await sql.begin(async (tx) => {
    const [row] = await tx<
      { pausedAt: Date | null; pauseReason: string | null; cancelledAt: Date | null }[]
    >`
      SELECT paused_at AS "pausedAt", pause_reason AS "pauseReason", cancelled_at AS "cancelledAt"
      FROM lead_waves WHERE id = ${id} FOR UPDATE
    `;
    if (!row) throw new WaveError('not_found', 'There is no such wave.');
    if (row.cancelledAt) throw new WaveError('unscheduled', 'This wave was unscheduled.');
    if (paused && row.pausedAt) throw new WaveError('already_paused', 'This wave is paused.');
    if (!paused && !row.pausedAt) throw new WaveError('not_paused', 'This wave is not paused.');
    // Resuming acknowledges the bounces and complaints so far: only new ones pause it again.
    const [seen] = paused ? [] : await selectWaves(tx, [id]);
    await (paused
      ? tx`
          UPDATE lead_waves
          SET paused_at = ${now}, pause_reason = ${change.reason}, paused_by = ${change.founderId}
          WHERE id = ${id}
        `
      : tx`
          UPDATE lead_waves w
          SET paused_at = NULL, pause_reason = NULL, paused_by = NULL,
              acknowledged_bounces = ${seen?.bounces ?? 0},
              acknowledged_complaints = ${seen?.complaints ?? 0}
          WHERE id = ${id}
        `);
    await writeAudit(
      tx,
      {
        actor: `founder:${change.founderId}`,
        action: paused ? 'lead_wave.pause' : 'lead_wave.resume',
        entity: `lead_wave:${id}`,
        before: { paused: Boolean(row.pausedAt), pauseReason: row.pauseReason },
        after: paused
          ? { paused, pauseReason: change.reason }
          : {
              paused,
              pauseReason: null,
              acknowledgedBounces: seen?.bounces ?? 0,
              acknowledgedComplaints: seen?.complaints ?? 0,
            },
        reason: change.reason,
      },
      now,
    );
  });
  const wave = await getWave(sql, id);
  if (!wave) throw new WaveError('not_found', 'There is no such wave.');
  return wave;
}

/**
 * Unschedules a wave that has sent nothing yet, as a founder, with a reason, audited: its leads go
 * back to waiting, and it stays as a record that no longer counts for the weekly spacing.
 */
export async function unscheduleWave(
  sql: postgres.Sql,
  id: string,
  change: WaveChange,
): Promise<Wave> {
  const now = change.now ?? new Date();
  await sql.begin(async (tx) => {
    const [row] = await tx<
      { startsAt: Date; cancelledAt: Date | null; pausedAt: Date | null; queued: boolean }[]
    >`
      SELECT w.starts_at AS "startsAt", w.cancelled_at AS "cancelledAt", w.paused_at AS "pausedAt",
             EXISTS (
               SELECT 1 FROM messages m JOIN leads l ON l.id = m.lead_id
               WHERE l.wave_id = w.id AND m.kind = 'sequence'
             ) AS queued
      FROM lead_waves w WHERE w.id = ${id} FOR UPDATE
    `;
    if (!row) throw new WaveError('not_found', 'There is no such wave.');
    if (row.cancelledAt) throw new WaveError('unscheduled', 'This wave was unscheduled.');
    // Decided by what has gone out, not the clock: a wave paused before its start can still be
    // unscheduled after it. (leads_wave_fixed refuses the release if an email slips in meanwhile.)
    if (row.queued) {
      throw new WaveError(
        'started',
        row.pausedAt
          ? 'This wave has started sending. Resume it, or keep it paused.'
          : 'This wave has started sending: pause it instead.',
      );
    }
    // Nothing has been sent before a wave starts, so its leads may leave it (leads_wave_fixed).
    const released = await tx`UPDATE leads SET wave_id = NULL WHERE wave_id = ${id}`;
    await tx`
      UPDATE lead_waves
      SET cancelled_at = ${now}, cancel_reason = ${change.reason}, cancelled_by = ${change.founderId},
          paused_at = NULL, pause_reason = NULL, paused_by = NULL
      WHERE id = ${id}
    `;
    await writeAudit(
      tx,
      {
        actor: `founder:${change.founderId}`,
        action: 'lead_wave.unschedule',
        entity: `lead_wave:${id}`,
        before: { startsAt: row.startsAt.toISOString(), leads: released.count },
        after: { unscheduled: true, leads: 0 },
        reason: change.reason,
      },
      now,
    );
  });
  const wave = await getWave(sql, id);
  if (!wave) throw new WaveError('not_found', 'There is no such wave.');
  return wave;
}

/** A wave that paused itself, and why. */
export interface AutoPause {
  waveId: string;
  startsAt: Date;
  reason: string;
}

const percent = (count: number, of: number) => `${((count / of) * 100).toFixed(1)}%`;

/**
 * Pauses every running wave whose bounces pass 3% or complaints pass 0.1% of the leads it has
 * emailed (P21), audited as the sequence job; returns the waves it paused. A wave with nothing more
 * to send has nothing to pause, and one that is done still has E3 to send, once there is news: most
 * complaints about E2 come after the last of them went. Rates are counted in whole basis points, so no
 * rounding lets a wave through.
 */
export async function autoPauseWaves(
  tx: postgres.TransactionSql,
  now: Date,
  limits: { bounce: number; complaint: number } = WAVE_PAUSE_BPS,
): Promise<AutoPause[]> {
  const running = await tx<{ id: string; startsAt: Date }[]>`
    SELECT id, starts_at AS "startsAt" FROM lead_waves
    WHERE paused_at IS NULL AND cancelled_at IS NULL AND starts_at <= ${now}
    FOR UPDATE SKIP LOCKED
  `;
  if (running.length === 0) return [];
  const waves = await selectWaves(
    tx,
    running.map((w) => w.id),
  );
  const paused: AutoPause[] = [];
  for (const wave of waves) {
    const emailed = wave.e1Sent;
    if (emailed === 0 || wave.remaining + wave.waitForNews === 0) continue;
    // Past the limit, and with a bounce or complaint the founders have not yet seen on a resume.
    const over = (count: number, acknowledged: number, bps: number) =>
      count > acknowledged && count * 10_000 > emailed * bps;
    let reason: string | null = null;
    if (over(wave.complaints, wave.acknowledgedComplaints, limits.complaint)) {
      reason = `Paused itself: ${wave.complaints} ${wave.complaints === 1 ? 'complaint' : 'complaints'} from ${emailed} leads emailed (${percent(wave.complaints, emailed)}), above ${limits.complaint / 100}%.`;
    } else if (over(wave.bounces, wave.acknowledgedBounces, limits.bounce)) {
      reason = `Paused itself: ${wave.bounces} ${wave.bounces === 1 ? 'bounce' : 'bounces'} from ${emailed} leads emailed (${percent(wave.bounces, emailed)}), above ${limits.bounce / 100}%.`;
    }
    if (!reason) continue;
    await tx`
      UPDATE lead_waves SET paused_at = ${now}, pause_reason = ${reason}, paused_by = NULL
      WHERE id = ${wave.id} AND paused_at IS NULL
    `;
    await writeAudit(
      tx,
      {
        actor: 'system:sequence-tick',
        action: 'lead_wave.auto_pause',
        entity: `lead_wave:${wave.id}`,
        before: { paused: false },
        after: {
          paused: true,
          emailed,
          bounces: wave.bounces,
          complaints: wave.complaints,
        },
        reason,
      },
      now,
    );
    paused.push({ waveId: wave.id, startsAt: wave.startsAt, reason });
  }
  return paused;
}

/** A wave paused by itself and still paused. */
export interface SelfPausedWave {
  id: string;
  startsAt: Date;
  pausedAt: Date;
  pauseReason: string;
}

/** The waves that paused themselves and are still paused, for their alerts. */
export function selfPausedWaves(sql: Sql): Promise<SelfPausedWave[]> {
  return sql<SelfPausedWave[]>`
    SELECT id, starts_at AS "startsAt", paused_at AS "pausedAt", pause_reason AS "pauseReason"
    FROM lead_waves
    WHERE paused_at IS NOT NULL AND paused_by IS NULL AND cancelled_at IS NULL
    ORDER BY paused_at
  `;
}

/** The prefix of the alerts a wave that paused itself raises (plan 3.8). */
export const WAVE_PAUSED_ALERT = 'wave_paused:';

/**
 * One alert per time a wave paused itself, so a wave that pauses itself again after a resume
 * tells the founders again; it closes once the wave runs.
 */
export const wavePausedAlertKey = (wave: { id: string; pausedAt: Date }) =>
  `${WAVE_PAUSED_ALERT}${wave.id}:${wave.pausedAt.getTime()}`;
