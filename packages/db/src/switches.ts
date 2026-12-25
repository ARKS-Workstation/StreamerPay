import type postgres from 'postgres';

import { withAudit } from './audit';

/**
 * Kill switches and the status banner (plan 3.8, 14.2). A switch that is on lets its feature run;
 * an owner turns it off to pause the feature. Every change is a founder's, with a reason, audited
 * in the same transaction (migration 0018 refuses anything else). Services read the switches
 * through `createSwitchReader`, whose cache sees a change within SWITCH_CACHE_MS.
 */

/** The switches every service knows; checkout has one per game, `checkout:<slug>`. */
export const KILL_SWITCHES = [
  'lead_waves',
  'agent_nudges',
  'overlay_alerts',
  'payout_drafting',
  'assistant',
] as const;

export type KillSwitch = (typeof KILL_SWITCHES)[number] | `checkout:${string}`;

/** The row that holds the site's status banner. */
export const STATUS_BANNER = 'status_banner';

/**
 * The row that says whether new streamers can sign up (M1a.28). It is a launch gate, not a kill
 * switch: until a founder sets it, `signupsOpenByDefault` decides.
 */
export const SIGNUPS_OPEN = 'signups_open';

/** Sign-ups start closed in production, where the legal texts must be final first (plan 17.2). */
export const signupsOpenByDefault = (appEnv: string): boolean => appEnv !== 'production';

export type BannerLevel = 'info' | 'warning' | 'danger';

/** One sentence under the header in every layout (design 7.3 Banner). */
export interface StatusBanner {
  message: string;
  level: BannerLevel;
  /** A path on the site (`/status`) or an https URL. */
  link: string | null;
}

export interface SwitchState {
  name: string;
  isOn: boolean;
  changedBy: string | null;
  changedAt: Date;
}

/**
 * How long a reader trusts what it read. A change committed at time t is seen by every read from
 * t + SWITCH_CACHE_MS on (plus the time of one query): within 10 seconds, as 14.2 asks.
 */
export const SWITCH_CACHE_MS = 5_000;

/** The names runtime_switches accepts (0012). */
const SWITCH_NAME = /^[a-z_]{1,64}(:[a-z0-9_]{1,64})?$/;

/**
 * A change's time: the requested one, or just after the last change if that is not earlier (two
 * founders a millisecond apart, or servers whose clocks differ), so time always moves forward.
 */
const stampAfter = (requested: Date, last: Date): Date =>
  requested.getTime() > last.getTime() ? requested : new Date(last.getTime() + 1);

/** A switch name no migration created. */
export class UnknownSwitchError extends Error {
  constructor(name: string) {
    super(`no switch named ${name}`);
    this.name = 'UnknownSwitchError';
  }
}

interface SwitchRow {
  name: string;
  is_on: boolean;
  changed_by: string | null;
  changed_at: Date;
  message: string | null;
  level: BannerLevel | null;
  link: string | null;
}

const toState = (row: SwitchRow): SwitchState => ({
  name: row.name,
  isOn: row.is_on,
  changedBy: row.changed_by,
  changedAt: row.changed_at,
});

const toBanner = (row: SwitchRow | undefined): StatusBanner | null =>
  row?.is_on && row.message && row.level
    ? { message: row.message, level: row.level, link: row.link }
    : null;

async function readAll(sql: postgres.Sql | postgres.TransactionSql): Promise<SwitchRow[]> {
  return sql<SwitchRow[]>`
    SELECT name, is_on, changed_by, changed_at, message, level, link
    FROM runtime_switches ORDER BY name
  `;
}

const NOT_KILL_SWITCHES: ReadonlySet<string> = new Set([STATUS_BANNER, SIGNUPS_OPEN]);

/** Every kill switch (not the banner or the sign-ups gate), for the console. */
export async function listSwitches(sql: postgres.Sql): Promise<SwitchState[]> {
  return (await readAll(sql)).filter((row) => !NOT_KILL_SWITCHES.has(row.name)).map(toState);
}

/** Open or closed: what a founder set, else `byDefault`. */
const signupsState = (row: SwitchRow | undefined, byDefault: boolean): boolean => {
  if (!row) throw new UnknownSwitchError(SIGNUPS_OPEN);
  return row.changed_by === null ? byDefault : row.is_on;
};

/** The sign-ups gate as it now stands, for the console. */
export async function storedSignups(sql: postgres.Sql, byDefault: boolean): Promise<SwitchState> {
  const [row] = await sql<SwitchRow[]>`
    SELECT name, is_on, changed_by, changed_at, message, level, link
    FROM runtime_switches WHERE name = ${SIGNUPS_OPEN}
  `;
  const isOn = signupsState(row, byDefault);
  if (!row) throw new UnknownSwitchError(SIGNUPS_OPEN);
  return { ...toState(row), isOn };
}

/** The banner as stored, shown or not, for the console. */
export async function storedBanner(
  sql: postgres.Sql,
): Promise<{ shown: boolean; banner: StatusBanner | null; changedAt: Date }> {
  const [row] = await sql<SwitchRow[]>`
    SELECT name, is_on, changed_by, changed_at, message, level, link
    FROM runtime_switches WHERE name = ${STATUS_BANNER}
  `;
  if (!row) throw new UnknownSwitchError(STATUS_BANNER);
  return {
    shown: row.is_on,
    banner:
      row.message && row.level ? { message: row.message, level: row.level, link: row.link } : null,
    changedAt: row.changed_at,
  };
}

export interface SwitchChange {
  founderId: string;
  reason: string;
  now?: Date;
}

/**
 * Turns a kill switch on (the feature runs) or off (paused), as a founder, with a reason, audited.
 * Returns the switch as it now is; setting it to what it already is changes nothing and writes
 * nothing.
 */
export async function setSwitch(
  sql: postgres.Sql,
  name: string,
  on: boolean,
  change: SwitchChange,
): Promise<SwitchState> {
  if (name === STATUS_BANNER || !SWITCH_NAME.test(name)) throw new UnknownSwitchError(name);
  return withAudit(
    sql,
    {
      actor: `founder:${change.founderId}`,
      action: 'runtime_switch.change',
      entity: `runtime_switch:${name}`,
      reason: change.reason,
      now: change.now,
    },
    async (tx, now) => {
      const [before] = await tx<SwitchRow[]>`
        SELECT name, is_on, changed_by, changed_at, message, level, link
        FROM runtime_switches WHERE name = ${name} FOR UPDATE
      `;
      if (!before) throw new UnknownSwitchError(name);
      // Decided under the lock: a founder who lost a race to make the same change changes nothing.
      // The sign-ups gate nobody has set yet stands at its default, so any choice is a change.
      const unset = name === SIGNUPS_OPEN && before.changed_by === null;
      if (before.is_on === on && !unset) {
        return { before: null, after: null, result: toState(before), unchanged: true };
      }
      const at = stampAfter(now, before.changed_at);
      const [updated] = await tx<SwitchRow[]>`
        UPDATE runtime_switches SET is_on = ${on}, changed_by = ${change.founderId}, changed_at = ${at}
        WHERE name = ${name}
        RETURNING name, is_on, changed_by, changed_at, message, level, link
      `;
      return {
        before: { isOn: before.is_on },
        after: { isOn: on },
        result: toState(updated ?? before),
        at,
      };
    },
  );
}

/** Shows the status banner (or hides it, with null), as a founder, with a reason, audited. */
export async function setStatusBanner(
  sql: postgres.Sql,
  banner: StatusBanner | null,
  change: SwitchChange,
): Promise<StatusBanner | null> {
  return withAudit(
    sql,
    {
      actor: `founder:${change.founderId}`,
      action: 'runtime_switch.change',
      entity: `runtime_switch:${STATUS_BANNER}`,
      reason: change.reason,
      now: change.now,
    },
    async (tx, now) => {
      const [before] = await tx<SwitchRow[]>`
        SELECT name, is_on, changed_by, changed_at, message, level, link
        FROM runtime_switches WHERE name = ${STATUS_BANNER} FOR UPDATE
      `;
      if (!before) throw new UnknownSwitchError(STATUS_BANNER);
      const at = stampAfter(now, before.changed_at);
      // Hiding keeps the last text, so it can be shown again as it was.
      const [after] = await tx<SwitchRow[]>`
        UPDATE runtime_switches
        SET is_on = ${banner !== null},
            message = ${banner ? banner.message : before.message},
            level = ${banner ? banner.level : before.level},
            link = ${banner ? banner.link : before.link},
            changed_by = ${change.founderId}, changed_at = ${at}
        WHERE name = ${STATUS_BANNER}
        RETURNING name, is_on, changed_by, changed_at, message, level, link
      `;
      return { before: toBanner(before), after: toBanner(after), result: toBanner(after), at };
    },
  );
}

export interface SwitchReader {
  /**
   * True when the feature is paused. A game with no checkout switch counts as paused: its switch
   * comes with the migration that adds the game. Any other unknown name throws.
   */
  isPaused(name: KillSwitch): Promise<boolean>;
  /** The banner to show, or null. */
  statusBanner(): Promise<StatusBanner | null>;
  /** Whether new streamers can sign up; `byDefault` stands until a founder sets it. */
  signupsOpen(byDefault: boolean): Promise<boolean>;
}

/**
 * Reads the switches through a cache: one query loads them all, and is trusted for `ttlMs`
 * (SWITCH_CACHE_MS). Concurrent reads share one query. A failed query throws to the caller and
 * leaves nothing cached, so the next read tries again.
 */
export function createSwitchReader(
  sql: postgres.Sql,
  options: { ttlMs?: number; clock?: () => number } = {},
): SwitchReader {
  const ttlMs = options.ttlMs ?? SWITCH_CACHE_MS;
  // Monotonic by default: a wall clock stepped back would keep a stale cache for as long.
  const clock = options.clock ?? (() => performance.now());
  let cached: { at: number; rows: Map<string, SwitchRow> } | null = null;
  let loading: Promise<Map<string, SwitchRow>> | null = null;

  const rows = async (): Promise<Map<string, SwitchRow>> => {
    const age = cached ? clock() - cached.at : Infinity;
    if (cached && age >= 0 && age < ttlMs) return cached.rows;
    loading ??= (async () => {
      const startedAt = clock();
      try {
        const loaded = new Map((await readAll(sql)).map((row) => [row.name, row]));
        cached = { at: startedAt, rows: loaded };
        return loaded;
      } finally {
        loading = null;
      }
    })();
    return loading;
  };

  return {
    async isPaused(name) {
      // The banner is not a kill switch, whatever a caller passes at run time.
      if ((name as string) === STATUS_BANNER) throw new UnknownSwitchError(name);
      const row = (await rows()).get(name);
      if (!row) {
        if (name.startsWith('checkout:')) return true;
        throw new UnknownSwitchError(name);
      }
      return !row.is_on;
    },
    async statusBanner() {
      return toBanner((await rows()).get(STATUS_BANNER));
    },
    async signupsOpen(byDefault) {
      return signupsState((await rows()).get(SIGNUPS_OPEN), byDefault);
    },
  };
}
