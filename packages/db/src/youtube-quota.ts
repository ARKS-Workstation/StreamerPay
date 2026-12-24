import { quotaDay, type Logger } from '@sp/domain';
import type postgres from 'postgres';

/**
 * What we use of YouTube's quota (plan 10.2, migration 0056): every call, made by the worker or by
 * the site, is counted here before it is made. YouTube keeps the real count, and tells us only when
 * there is nothing left.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const HOUR = 3_600_000;

/**
 * Once YouTube has answered that the day's quota is used up, monitoring leaves it alone for this
 * long. No longer, because the new day may not begin at the same second for both of us.
 */
const PAUSE_HOURS = 1;

export interface YouTubeUsage {
  /** The day by YouTube's calendar, such as `2026-12-24`. */
  day: string;
  units: number;
  /** YouTube says that nothing is left, or did within the last two hours. */
  refused: boolean;
}

/** What has been used of the quota on the day of `at`. */
export async function youTubeUsage(sql: Sql, at: Date): Promise<YouTubeUsage> {
  const day = quotaDay(at);
  const [row] = await sql<{ units: number; refused: boolean }[]>`
    SELECT units, coalesce(refused_at > ${new Date(at.getTime() - 2 * PAUSE_HOURS * HOUR)}, false)
             AS refused
    FROM youtube_quota WHERE day = ${day}
  `;
  return { day, units: row?.units ?? 0, refused: row?.refused ?? false };
}

/**
 * Counts `units` of the quota as used at `at`, and gives the day's total with them. Null, with
 * nothing counted, when that would be more than `most`, or during the pause after a refusal.
 */
async function count(
  sql: Sql,
  { units, most, at }: { units: number; most: number | null; at: Date },
): Promise<number | null> {
  const paused = new Date(at.getTime() - PAUSE_HOURS * HOUR);
  const [row] = await sql<{ units: number }[]>`
    INSERT INTO youtube_quota AS q (day, units) VALUES (${quotaDay(at)}, ${units})
    ON CONFLICT (day) DO UPDATE SET units = q.units + EXCLUDED.units
      WHERE ${most}::int IS NULL
        OR (q.units + EXCLUDED.units <= ${most} AND (q.refused_at > ${paused}) IS NOT TRUE)
    RETURNING units
  `;
  return row?.units ?? null;
}

/** Keeps count for `youTubeApi` in @sp/integrations. */
export interface YouTubeQuotaMeter {
  /** Before each call. False when it is not to be made. */
  spend: (call: string, units: number) => Promise<boolean>;
  /** YouTube has answered that the day's quota is used up. */
  refused: () => Promise<void>;
}

/**
 * Counts and logs what each call costs. With `most`, a call that would go beyond it is not made;
 * without, every call is, and nothing that goes wrong with the counting stops one.
 */
export function youTubeMeter(
  sql: postgres.Sql,
  options: { log: Logger; most?: number; clock?: () => Date },
): YouTubeQuotaMeter {
  const { log } = options;
  const clock = options.clock ?? (() => new Date());
  const most = options.most ?? null;
  return {
    async spend(call, units) {
      try {
        const today = await count(sql, { units, most, at: clock() });
        if (today === null) return false;
        log.info({ call, units, today }, 'YouTube quota');
      } catch (error) {
        if (most !== null) throw error;
        log.error({ err: error, call, units }, 'could not count a YouTube call');
      }
      return true;
    },
    async refused() {
      const at = clock();
      log.warn('YouTube says that the quota is used up');
      await sql`
        INSERT INTO youtube_quota (day, units, refused_at) VALUES (${quotaDay(at)}, 0, ${at})
        ON CONFLICT (day) DO UPDATE SET refused_at = EXCLUDED.refused_at
      `.catch((error: unknown) => {
        log.error({ err: error }, 'could not note that the YouTube quota is used up');
      });
    },
  };
}
