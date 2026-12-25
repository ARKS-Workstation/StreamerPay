import type postgres from 'postgres';

import { clearQueueItem, openQueueItem } from './founder-queue';
import {
  faultSubject,
  findFaults,
  MONEY_CHECKS,
  moneyCheck,
  readFaultSubject,
  type Checked,
  type Fault,
  type MoneyCheck,
} from './money-checks';
import { QUEUE_KINDS } from './queue-kinds';

/**
 * Runs the checks of the money (plan 5.7, 3.8) over what has changed, or over everything, and brings
 * what they find to the founders: an item in the queue for each order, streamer or payout that is wrong.
 * An item closes by itself once its check finds nothing any more. The ledger is only ever read.
 */

/** `changed`: what has changed since the last run that came to its end; `all`: everything there is. */
export type CheckRun = 'changed' | 'all';

/** Who the audit log names when an item closes by itself. */
export const LEDGER_CHECKS_ACTOR = 'system:ledger-checks';

/** Looked at together, by each check in turn. */
const LOT = 1000;
/** More than this of one kind at once is one trouble and not a hundred. The next runs bring the rest. */
const OPENED_AT_ONCE = 50;
/** As many of one kind are kept in memory with their amounts; the others are only counted. */
const KEPT = 500;
/** A change has the time at which its transaction began, and none takes as long as this. */
const LOOK_BACK = '1 hour';

export interface MoneyCheckRun {
  /** How many orders were looked at. */
  orders: number;
  /** What is wrong, and that no founder has accepted. */
  faults: number;
  /** Items that came into the queue, and that closed by themselves. */
  opened: number;
  cleared: number;
  /** Checks that could not be made. What they had found before stays as it is. */
  failed: { check: MoneyCheck; error: unknown }[];
}

export interface MoneyCheckOptions {
  run: CheckRun;
  clock?: () => Date;
  signal?: AbortSignal;
  lot?: number;
  /** For tests: other ways to look. */
  find?: typeof findFaults;
}

type Ids = Promise<{ id: string }[]>;

/** Every ID there is of a kind, after `after`, in order. */
const PAGE_OF: Record<Checked, (sql: postgres.Sql, after: string | null, limit: number) => Ids> = {
  order: (sql, after, limit) => sql`
    SELECT id FROM orders WHERE ${after}::uuid IS NULL OR id > ${after}::uuid
    ORDER BY id LIMIT ${limit}
  `,
  // Only those with a boost: there is nothing else to look at.
  streamer: (sql, after, limit) => sql`
    SELECT DISTINCT account_id AS id FROM ledger_entries
    WHERE line = 'boost' AND account_id IS NOT NULL
      AND (${after}::uuid IS NULL OR account_id > ${after}::uuid)
    ORDER BY account_id LIMIT ${limit}
  `,
  payout: (sql, after, limit) => sql`
    SELECT id FROM payouts WHERE ${after}::uuid IS NULL OR id > ${after}::uuid
    ORDER BY id LIMIT ${limit}
  `,
};

/** What has changed since a moment: the thing itself, what the ledger or Stripe says of it, or both. */
const CHANGED: Record<Checked, (sql: postgres.Sql, since: Date) => Ids> = {
  order: (sql, since) => sql`
    SELECT id FROM orders WHERE updated_at >= ${since}
    UNION
    SELECT order_id FROM ledger_entry_groups WHERE created_at >= ${since} AND order_id IS NOT NULL
    UNION
    SELECT named.id FROM stripe_balance_transactions t CROSS JOIN LATERAL (
      SELECT o.id FROM orders o WHERE o.stripe_charge_id = t.source_id
      UNION ALL SELECT s.order_id FROM second_payments s WHERE s.charge_id = t.source_id
      UNION ALL SELECT r.order_id FROM refunds r WHERE r.stripe_refund_id = t.source_id
      UNION ALL SELECT d.order_id FROM disputes d WHERE d.stripe_dispute_id = t.source_id
    ) named
    WHERE t.stored_at >= ${since}
    ORDER BY 1
  `,
  streamer: (sql, since) => sql`
    SELECT DISTINCT account_id AS id FROM ledger_entries
    WHERE line = 'boost' AND account_id IS NOT NULL AND created_at >= ${since}
    ORDER BY 1
  `,
  payout: (sql, since) => sql`
    SELECT id FROM payouts
    WHERE greatest(created_at, exported_at, left_at, paid_at, failed_at) >= ${since} ORDER BY id
  `,
};

/** An item of a check that waits in the queue. */
interface OpenFault {
  itemId: string;
  check: MoneyCheck;
  id: string;
}

async function openFaults(sql: postgres.Sql): Promise<OpenFault[]> {
  const rows = await sql<{ itemId: string; about: string }[]>`
    SELECT id AS "itemId", substr(subject, length('invariant:') + 1) AS about
    FROM founder_queue_items WHERE kind = 'invariant' AND status = 'open' ORDER BY id
  `;
  return rows.flatMap(({ itemId, about }) => {
    const fault = readFaultSubject(about);
    return fault ? [{ itemId, ...fault }] : [];
  });
}

/** From when on to look at what changed; null when nothing was ever looked at. */
async function changesFrom(sql: postgres.Sql): Promise<Date | null> {
  // After a look at everything, there is no need to go back further than that.
  const [last] = await sql<{ from: Date | null }[]>`
    SELECT max(began_at) - ${LOOK_BACK}::interval AS "from" FROM ledger_check_runs
  `;
  return last?.from ?? null;
}

const evidenceOf = (check: MoneyCheck, { facts }: Fault) =>
  QUEUE_KINDS.invariant.evidence.parse({ summary: moneyCheck(check).title, facts });

/** Whether a founder has looked at exactly this before, and left it as it is. */
async function isAccepted(sql: postgres.Sql, check: MoneyCheck, fault: Fault): Promise<boolean> {
  const [accepted] = await sql`
    SELECT 1 FROM founder_queue_items
    WHERE kind = 'invariant' AND subject = ${faultSubject(check, fault.id)}
      AND resolution = 'accept'
      AND evidence = ${sql.json(evidenceOf(check, fault) as unknown as postgres.JSONValue)}::jsonb
    LIMIT 1
  `;
  return accepted !== undefined;
}

/**
 * One run of every check. Two at once, or one after another, end the same: there is one open item for a
 * fault. A check that cannot be made keeps none of the others from being made, but such a run does not
 * count as one, and the next looks at the same again.
 */
export async function runMoneyChecks(
  sql: postgres.Sql,
  { run, clock = () => new Date(), signal, lot = LOT, find = findFaults }: MoneyCheckOptions,
): Promise<MoneyCheckRun> {
  const [{ at: beganAt } = { at: new Date() }] = await sql<{ at: Date }[]>`
    SELECT clock_timestamp() AS at
  `;
  const now = clock();
  const since = run === 'changed' ? await changesFrom(sql) : null;
  const open = await openFaults(sql);
  const waiting = new Set(open.map(({ check, id }) => faultSubject(check, id)));
  const failed = new Map<MoneyCheck, unknown>();
  const found = new Map<string, { check: MoneyCheck; fault: Fault }>();
  const counted = new Map<MoneyCheck, number>();
  let orders = 0;

  // Not named `of`: the web app's compiler cannot read `for (const of of …)`.
  for (const thing of ['order', 'streamer', 'payout'] as const) {
    const checks = MONEY_CHECKS.filter((name) => moneyCheck(name).of === thing);
    const again = open.filter(({ check }) => moneyCheck(check).of === thing).map(({ id }) => id);
    for await (const ids of lotsOf(sql, thing, { since, again, lot })) {
      signal?.throwIfAborted();
      if (thing === 'order') orders += ids.length;
      for (const check of checks) {
        if (failed.has(check)) continue;
        try {
          for (const fault of await find(sql, check, { ids, now })) {
            const subject = faultSubject(check, fault.id);
            const count = (counted.get(check) ?? 0) + 1;
            counted.set(check, count);
            if (count <= KEPT || waiting.has(subject)) found.set(subject, { check, fault });
          }
        } catch (error) {
          failed.set(check, error);
        }
      }
    }
  }

  const all = [...counted.values()].reduce((sum, count) => sum + count, 0);
  const result: MoneyCheckRun = { orders, faults: all, opened: 0, cleared: 0, failed: [] };
  for (const { itemId, check, id } of open) {
    if (failed.has(check) || found.has(faultSubject(check, id))) continue;
    const reason = 'The check finds nothing wrong any more';
    if (await clearQueueItem(sql, itemId, { actor: LEDGER_CHECKS_ACTOR, reason, now: clock() })) {
      result.cleared += 1;
    }
  }
  const opened = new Map<MoneyCheck, number>();
  for (const [subject, { check, fault }] of found) {
    if (waiting.has(subject)) continue;
    if (await isAccepted(sql, check, fault)) {
      result.faults -= 1;
      continue;
    }
    const before = opened.get(check) ?? 0;
    if (before >= OPENED_AT_ONCE) continue;
    const item = { kind: 'invariant', subject, evidence: evidenceOf(check, fault) } as const;
    if ((await openQueueItem(sql, { ...item, now: clock() })).opened) {
      opened.set(check, before + 1);
      result.opened += 1;
    }
  }
  result.failed = [...failed].map(([check, error]) => ({ check, error }));
  if (failed.size === 0) {
    await sql`
      INSERT INTO ledger_check_runs (run, began_at, finished_at, orders, faults)
      VALUES (${run}, ${beganAt}, clock_timestamp(), ${orders}, ${result.faults})
      ON CONFLICT (run) DO UPDATE SET began_at = excluded.began_at,
        finished_at = excluded.finished_at, orders = excluded.orders, faults = excluded.faults
      -- Of two at once the later one counts.
      WHERE ledger_check_runs.began_at < excluded.began_at
    `;
  }
  return result;
}

/** What to look at, a lot at a time: everything, or what has changed and what was wrong the last time. */
async function* lotsOf(
  sql: postgres.Sql,
  of: Checked,
  { since, again, lot }: { since: Date | null; again: readonly string[]; lot: number },
): AsyncGenerator<string[]> {
  if (since) {
    const changed = (await CHANGED[of](sql, since)).map(({ id }) => id);
    const ids = [...new Set([...changed, ...again])];
    for (let i = 0; i < ids.length; i += lot) yield ids.slice(i, i + lot);
    return;
  }
  for (let after: string | null = null; ;) {
    const page: { id: string }[] = await PAGE_OF[of](sql, after, lot);
    if (page.length > 0) yield page.map(({ id }) => id);
    if (page.length < lot) return;
    after = page.at(-1)?.id ?? null;
  }
}

/**
 * Closes what only one side had (`unmatchedMoney`) once both have it: a movement at Stripe whose payment,
 * refund or dispute we know by now, or one of ours for which Stripe has moved the money. How many.
 */
export async function clearMatched(sql: postgres.Sql, now: Date): Promise<number> {
  const matched = await sql<{ id: string }[]>`
    SELECT q.id FROM founder_queue_items q
    CROSS JOIN LATERAL (
      SELECT split_part(q.subject, ':', 1) AS side, split_part(q.subject, ':', 2) AS name,
        CASE WHEN split_part(q.subject, ':', 2) ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN split_part(q.subject, ':', 2)::uuid END AS id
    ) about
    WHERE q.kind = 'reconciliation' AND q.status = 'open' AND (
      EXISTS (
        SELECT FROM stripe_balance_transactions t WHERE about.side = 'stripe' AND t.id = about.name
          AND CASE t.subject
            WHEN 'payment' THEN EXISTS (SELECT FROM orders WHERE stripe_charge_id = t.source_id)
              OR EXISTS (SELECT FROM second_payments WHERE charge_id = t.source_id)
            WHEN 'refund' THEN EXISTS (SELECT FROM refunds WHERE stripe_refund_id = t.source_id)
            WHEN 'dispute' THEN EXISTS (SELECT FROM disputes WHERE stripe_dispute_id = t.source_id)
            ELSE false
          END
      )
      OR EXISTS (
        SELECT FROM stripe_balance_transactions t WHERE t.source_id = CASE about.side
          -- A second payment goes by its charge.
          WHEN 'stripe' THEN about.name
          WHEN 'order' THEN (SELECT stripe_charge_id FROM orders WHERE id = about.id)
          WHEN 'refund' THEN (SELECT stripe_refund_id FROM refunds WHERE id = about.id)
          WHEN 'dispute' THEN (SELECT stripe_dispute_id FROM disputes WHERE id = about.id)
        END
      )
    )
    ORDER BY q.id
  `;
  const by = { actor: LEDGER_CHECKS_ACTOR, reason: 'Both sides have it by now', now };
  let cleared = 0;
  for (const { id } of matched) if (await clearQueueItem(sql, id, by)) cleared += 1;
  return cleared;
}

/** A check with something wrong that waits in the queue. */
export interface FailingCheck {
  check: MoneyCheck;
  /** How many items there are. */
  count: number;
  /** What the first of them are about, the oldest first. */
  ids: string[];
}

/** The checks that have something in the queue at this moment, for the alert about each. */
export async function failingChecks(sql: postgres.Sql, few = 5): Promise<FailingCheck[]> {
  const by = new Map<MoneyCheck, string[]>();
  for (const { check, id } of await openFaults(sql)) by.set(check, [...(by.get(check) ?? []), id]);
  return MONEY_CHECKS.flatMap((check) => {
    const ids = by.get(check);
    return ids ? [{ check, count: ids.length, ids: ids.slice(0, few) }] : [];
  });
}

/** When the checks last came to their end, and what they looked at. */
export interface LastCheckRun {
  run: CheckRun;
  finishedAt: Date;
  orders: number;
  faults: number;
}

/** The last run of each kind; none for one that never came to its end. */
export async function lastCheckRuns(sql: postgres.Sql): Promise<LastCheckRun[]> {
  const rows = await sql<LastCheckRun[]>`
    SELECT run, finished_at AS "finishedAt", orders, faults FROM ledger_check_runs ORDER BY run
  `;
  return rows.map((row) => ({ ...row }));
}
