import type postgres from 'postgres';

/**
 * Founder alerts (plan 3.8): every alert in the system goes through `raise()`, which opens an
 * incident or notes that the open one is still happening, and notifies the founders once per
 * incident. A notification that fails is tried again at the next raise. When the condition is
 * gone, `clear()` closes the incident, so its next occurrence alerts again.
 */

export interface Alert {
  /** What is wrong, stable while it lasts: 'queue_stalled:resend-event'. */
  key: string;
  /** One line for the email subject and the console. */
  title: string;
  detail?: Record<string, unknown>;
}

export interface Incident {
  id: string;
  key: string;
  title: string;
  detail: Record<string, unknown>;
  openedAt: Date;
  lastSeenAt: Date;
  notifiedAt: Date | null;
}

/** Tells the founders about a new incident (email now, phone push through Sentry; M0.36). */
export type AlertNotifier = (incident: Incident) => Promise<void>;

export interface RaiseResult {
  incident: Incident;
  /** True when this raise opened the incident. */
  opened: boolean;
  /** True when the founders were told during this raise. */
  notified: boolean;
}

export interface Alerter {
  /**
   * Opens an incident, or notes that the open one is still happening. Its detail stays as it was
   * when it opened, so a retried notification is the same message.
   */
  raise(alert: Alert): Promise<RaiseResult>;
  /**
   * Closes the open incident with this key, if any, after notifying the founders if that never
   * happened (throwing, and leaving it open, if that fails). True if one was open.
   */
  clear(key: string): Promise<boolean>;
  /** Open incidents whose key starts with one of `prefixes`. */
  open(prefixes: readonly string[]): Promise<Incident[]>;
}

interface IncidentRow {
  id: string;
  key: string;
  title: string;
  detail: Record<string, unknown>;
  opened_at: Date;
  last_seen_at: Date;
  notified_at: Date | null;
  inserted: boolean;
}

const toIncident = (row: IncidentRow): Incident => ({
  id: row.id,
  key: row.key,
  title: row.title,
  detail: row.detail,
  openedAt: row.opened_at,
  lastSeenAt: row.last_seen_at,
  notifiedAt: row.notified_at,
});

export function createAlerter(
  sql: postgres.Sql,
  notify: AlertNotifier,
  options: { clock?: () => Date } = {},
): Alerter {
  const clock = options.clock ?? (() => new Date());
  return {
    async raise(alert) {
      const now = clock();
      const [row] = await sql<IncidentRow[]>`
        INSERT INTO alert_incidents (key, title, detail, opened_at, last_seen_at)
        VALUES (${alert.key}, ${alert.title}, ${sql.json((alert.detail ?? {}) as postgres.JSONValue)},
                ${now}, ${now})
        ON CONFLICT (key) WHERE cleared_at IS NULL DO UPDATE
          SET last_seen_at = GREATEST(alert_incidents.last_seen_at, EXCLUDED.last_seen_at)
        RETURNING id, key, title, detail, opened_at, last_seen_at, notified_at, (xmax = 0) AS inserted
      `;
      if (!row) throw new Error('the incident was not recorded');
      const incident = toIncident(row);
      if (incident.notifiedAt) return { incident, opened: row.inserted, notified: false };

      // At least once: notify, then record it. A failure leaves it to the next raise.
      await notify(incident);
      const notifiedAt = clock();
      await sql`
        UPDATE alert_incidents SET notified_at = ${notifiedAt}
        WHERE id = ${incident.id} AND notified_at IS NULL AND cleared_at IS NULL
      `;
      return { incident: { ...incident, notifiedAt }, opened: row.inserted, notified: true };
    },

    async clear(key) {
      const [open] = await sql<IncidentRow[]>`
        SELECT id, key, title, detail, opened_at, last_seen_at, notified_at, false AS inserted
        FROM alert_incidents WHERE key = ${key} AND cleared_at IS NULL
      `;
      if (!open) return false;
      // An incident nobody was told about is told before it closes: a short incident during a
      // mail outage is still reported once the mail works. Until then it stays open.
      if (!open.notified_at) {
        await notify(toIncident(open));
        await sql`
          UPDATE alert_incidents SET notified_at = ${clock()}
          WHERE id = ${open.id} AND notified_at IS NULL AND cleared_at IS NULL
        `;
      }
      const cleared = await sql`
        UPDATE alert_incidents SET cleared_at = ${clock()} WHERE id = ${open.id} AND cleared_at IS NULL
      `;
      return cleared.count > 0;
    },

    async open(prefixes) {
      if (prefixes.length === 0) return [];
      const rows = await sql<IncidentRow[]>`
        SELECT id, key, title, detail, opened_at, last_seen_at, notified_at, false AS inserted
        FROM alert_incidents
        WHERE cleared_at IS NULL AND key LIKE ANY (${prefixes.map((p) => `${p.replace(/[\\%_]/g, '\\$&')}%`)})
        ORDER BY opened_at
      `;
      return rows.map(toIncident);
    },
  };
}

/** The addresses alerts go to: every live founder's. */
export async function founderAlertRecipients(sql: postgres.Sql): Promise<string[]> {
  const rows = await sql<{ email: string }[]>`
    SELECT u.email FROM founders f JOIN users u ON u.id = f.user_id
    WHERE u.deleted_at IS NULL ORDER BY u.email
  `;
  return rows.map((row) => row.email);
}
