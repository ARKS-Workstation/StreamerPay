import type postgres from 'postgres';

/** What a creator set about their own dashboard (0033; design 7.3, 8.1, 8.2). */
export interface DashboardSettings {
  /** Single-key shortcuts (8.2). */
  shortcuts: boolean;
  /** Streamer-safe mode is on: amounts and private details are masked (8.1). */
  streamerSafe: boolean;
  /** It turns itself on when we see them go live (0044). */
  streamerSafeAuto: boolean;
  /** Early builds, which only a proven seller gets (0195, `perks.ts`). */
  earlyBuilds: boolean;
  /** Their channel under "Live now" on a game's page, likewise. */
  liveNow: boolean;
  /** A call with a founder may be offered to them (0150): off once they have closed the offer. */
  callOffer: boolean;
}

/** The settings of a creator who has changed none. */
export const DASHBOARD_DEFAULTS: Readonly<DashboardSettings> = {
  shortcuts: true,
  streamerSafe: false,
  streamerSafeAuto: true,
  earlyBuilds: false,
  liveNow: false,
  callOffer: true,
};

const COLUMN = {
  shortcuts: 'shortcuts',
  streamerSafe: 'streamer_safe',
  streamerSafeAuto: 'streamer_safe_auto',
  earlyBuilds: 'early_builds',
  liveNow: 'live_now',
  callOffer: 'call_offer',
} as const satisfies Record<keyof DashboardSettings, string>;

type Sql = postgres.Sql | postgres.TransactionSql;

export async function dashboardSettings(sql: Sql, creatorId: string): Promise<DashboardSettings> {
  const [row] = await sql<DashboardSettings[]>`
    SELECT shortcuts, streamer_safe AS "streamerSafe", streamer_safe_auto AS "streamerSafeAuto",
           early_builds AS "earlyBuilds", live_now AS "liveNow", call_offer AS "callOffer"
    FROM dashboard_settings WHERE creator_id = ${creatorId}
  `;
  return row ? { ...row } : { ...DASHBOARD_DEFAULTS };
}

/**
 * Turns one setting on or off; the others stay as they are, but for streamer-safe mode: letting it
 * turn itself on does so at once for someone who is live already.
 */
export async function saveDashboardSetting(
  sql: Sql,
  creatorId: string,
  setting: keyof DashboardSettings,
  on: boolean,
  now: Date,
): Promise<void> {
  const column = sql(COLUMN[setting]);
  await sql`
    INSERT INTO dashboard_settings (creator_id, ${column}, updated_at)
    VALUES (${creatorId}, ${on}, ${now})
    ON CONFLICT (creator_id) DO UPDATE
    SET ${column} = excluded.${column}, updated_at = excluded.updated_at
  `;
  if (setting === 'streamerSafeAuto' && on && (await isCreatorLive(sql, creatorId, now))) {
    await saveDashboardSetting(sql, creatorId, 'streamerSafe', true, now);
  }
}

/** Not a time zone that the database knows. */
const isUnknownZone = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === '22023';

/**
 * Keeps the time zone that a creator's browser named last, for what we count by their day (design
 * 4.3). One that the database does not know changes nothing: its list may be older than theirs.
 */
export async function saveTimeZone(
  sql: postgres.Sql,
  creatorId: string,
  timeZone: string,
  now: Date,
): Promise<void> {
  try {
    await sql`
      INSERT INTO dashboard_settings AS s (creator_id, time_zone, updated_at)
      VALUES (${creatorId}, ${timeZone}, ${now})
      ON CONFLICT (creator_id) DO UPDATE
      SET time_zone = excluded.time_zone, updated_at = excluded.updated_at
      WHERE s.time_zone IS DISTINCT FROM excluded.time_zone
    `;
  } catch (error) {
    if (!isUnknownZone(error)) throw error;
  }
}

/** The time zone that a creator's browser named last, for the dates in our emails; null for none. */
export async function savedTimeZone(sql: Sql, creatorId: string): Promise<string | null> {
  const [row] = await sql<{ timeZone: string | null }[]>`
    SELECT time_zone AS "timeZone" FROM dashboard_settings WHERE creator_id = ${creatorId}
  `;
  return row?.timeZone ?? null;
}

/** Whether we see a creator live, on either platform, or maybe live on YouTube (plan 10.1, 10.2). */
export type SeenLive = 'live' | 'maybe' | null;

export async function creatorSeenLive(sql: Sql, creatorId: string, now: Date): Promise<SeenLive> {
  const [row] = await sql<{ live: boolean | null }[]>`
    SELECT bool_or(is_live) AS live FROM live_status
    WHERE creator_id = ${creatorId} AND (is_live OR maybe_live_until > ${now})
  `;
  if (typeof row?.live !== 'boolean') return null;
  return row.live ? 'live' : 'maybe';
}

/** Whether they are live or maybe live: what nudges wait for (plan 11.4). */
export async function isCreatorLive(sql: Sql, creatorId: string, now: Date): Promise<boolean> {
  return (await creatorSeenLive(sql, creatorId, now)) !== null;
}
