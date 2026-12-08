import { WAVE_EVERY_DAYS, WAVE_PAUSE_BPS, WAVE_SIZE } from '@sp/config';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import { createLeadWave, SEQUENCE_STEP_ATTEMPTS } from './sequence';

/**
 * Waves (plan 11.2, P21): a founder schedules weekly waves of 100 to 300 leads; a wave pauses
 * itself when its bounces pass 3% or its complaints pass 0.1% of the leads it has emailed, and a
 * founder can pause or resume one. Every change is audited.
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
  /** Emailed leads that bounced, or complained. */
  bounces: number;
  complaints: number;
  /** Leads the sequence may still email (no stop, a step still to go and tries left). */
  remaining: number;
  pausedAt: Date | null;
  pauseReason: string | null;
  /** The founder who paused it, and their address; null when it paused itself or runs. */
  pausedBy: string | null;
  pausedByEmail: string | null;
  /** The bounces and complaints a founder saw when last resuming it. */
  acknowledgedBounces: number;
  acknowledgedComplaints: number;
}

export type WaveStatus = 'scheduled' | 'sending' | 'paused' | 'done';

/** A wave's state: paused first, then not started yet, then still sending or done. */
export function waveStatus(wave: Wave, now: Date): WaveStatus {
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
           count(l.id)::int AS leads,
           count(l.id) FILTER (WHERE s.e1_sent)::int AS "e1Sent",
           count(l.id) FILTER (WHERE s.e2_sent)::int AS "e2Sent",
           count(l.id) FILTER (WHERE s.e1_sent AND l.status = 'bounced')::int AS bounces,
           count(l.id) FILTER (WHERE s.e1_sent AND l.status = 'complained')::int AS complaints,
           count(l.id) FILTER (
             WHERE lead_sequence_stop(l.id) IS NULL AND NOT s.e2_had AND NOT s.e1_ended
               AND s.e1_refused < ${SEQUENCE_STEP_ATTEMPTS}
               AND s.e2_refused < ${SEQUENCE_STEP_ATTEMPTS}
           )::int AS remaining
    FROM lead_waves w
    LEFT JOIN users pu ON pu.id = w.paused_by
    LEFT JOIN leads l ON l.wave_id = w.id
    LEFT JOIN LATERAL (
      SELECT
        coalesce(bool_or(m.sequence_step = 1 AND m.sent_at IS NOT NULL), false) AS e1_sent,
        coalesce(bool_or(m.sequence_step = 2 AND m.sent_at IS NOT NULL), false) AS e2_sent,
        -- E2 is the lead's (sent, on its way, or ended), unless refused or held back.
        coalesce(bool_or(m.sequence_step = 2 AND (m.cancel_reason IS NULL
          OR m.cancel_reason NOT IN ('refused', 'paused'))), false) AS e2_had,
        -- E1 ended without being sent, so E2 never follows.
        coalesce(bool_or(m.sequence_step = 1 AND m.sent_at IS NULL AND m.cancel_reason IS NOT NULL
          AND m.cancel_reason NOT IN ('refused', 'paused')), false) AS e1_ended,
        count(*) FILTER (WHERE m.sequence_step = 1 AND m.cancel_reason = 'refused') AS e1_refused,
        count(*) FILTER (WHERE m.sequence_step = 2 AND m.cancel_reason = 'refused') AS e2_refused
      FROM messages m WHERE m.lead_id = l.id
    ) s ON true
    WHERE ${ids === null} OR w.id = ANY(${ids ?? []}::uuid[])
    GROUP BY w.id, pu.email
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
  'not_found' | 'none_waiting' | 'size' | 'in_past' | 'too_soon' | 'already_paused' | 'not_paused';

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

/** A start as the console's messages say it: "Dec 21, 09:00 UTC". */
export function waveTime(at: Date): string {
  const date = at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const time = at.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  });
  return `${date}, ${time} UTC`;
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
 * that passed the mail check first, then by form date. Waves are weekly: one may start no sooner
 * than a week after the latest. Concurrent schedulers take turns, so two never pick the same week.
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
    const [latest] = await tx<{ startsAt: Date }[]>`
      SELECT starts_at AS "startsAt" FROM lead_waves ORDER BY starts_at DESC LIMIT 1
    `;
    if (latest) {
      const earliest = new Date(latest.startsAt.getTime() + WAVE_EVERY_DAYS * DAY_MS);
      if (input.startsAt.getTime() < earliest.getTime()) {
        throw new WaveError(
          'too_soon',
          `Waves are weekly: the latest starts ${waveTime(latest.startsAt)}, so the next can start from ${waveTime(earliest)}.`,
        );
      }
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
    const [row] = await tx<{ pausedAt: Date | null; pauseReason: string | null }[]>`
      SELECT paused_at AS "pausedAt", pause_reason AS "pauseReason"
      FROM lead_waves WHERE id = ${id} FOR UPDATE
    `;
    if (!row) throw new WaveError('not_found', 'There is no such wave.');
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

/** A wave that paused itself, and why. */
export interface AutoPause {
  waveId: string;
  startsAt: Date;
  reason: string;
}

const percent = (count: number, of: number) => `${((count / of) * 100).toFixed(1)}%`;

/**
 * Pauses every running wave whose bounces pass 3% or complaints pass 0.1% of the leads it has
 * emailed (P21), audited as the sequence job; returns the waves it paused. Rates are counted in
 * whole basis points, so no rounding lets a wave through.
 */
export async function autoPauseWaves(
  tx: postgres.TransactionSql,
  now: Date,
  limits: { bounce: number; complaint: number } = WAVE_PAUSE_BPS,
): Promise<AutoPause[]> {
  const running = await tx<{ id: string; startsAt: Date }[]>`
    SELECT id, starts_at AS "startsAt" FROM lead_waves
    WHERE paused_at IS NULL AND starts_at <= ${now}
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
    if (emailed === 0) continue;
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

/** The IDs of the waves paused now. */
export async function pausedWaveIds(sql: Sql): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`SELECT id FROM lead_waves WHERE paused_at IS NOT NULL`;
  return rows.map((row) => row.id);
}

/** The alert a wave that paused itself raises (plan 3.8), cleared once it resumes. */
export const WAVE_PAUSED_ALERT = 'wave_paused:';
