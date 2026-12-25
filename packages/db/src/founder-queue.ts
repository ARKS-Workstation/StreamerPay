import { FOUNDER_DIGEST } from '@sp/config';
import { isUuid } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit, writeAudit } from './audit';
import { jsonbSafe } from './provider-events';
import {
  QUEUE_KINDS,
  type DetailSources,
  type EvidenceSection,
  type FounderQueueKind,
  type LetterStart,
  type LetterToSend,
  type QueueDecision,
  type QueueEvidence,
  type QueueKind,
  type QueueKinds,
} from './queue-kinds';

/**
 * The founder queue (plan 14.2, P36): everything that needs a person, in one place, each item with
 * its evidence, the decisions its kind offers and, for time-critical kinds, what happens if nobody
 * decides (`queue-kinds.ts`). An item is decided once, by a founder or by its rule at the deadline,
 * whichever takes its row first; migration 0060 refuses anything else, and refuses a decision
 * without its audit row.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** Who the audit log names when the rule decides. */
export const QUEUE_RULE_ACTOR = 'system:founder_queue';

/** The resolution of an item that ended because what it was about is right again (0220). */
const CLEARED = 'cleared';

export interface QueueOutcome {
  /** `itself`: nobody decided, since what was found by comparing the books is right again. */
  by: 'founder' | 'rule' | 'itself';
  /** The deciding founder's address, while their account exists. */
  founderEmail: string | null;
  decision: string;
  choice: string | null;
  at: Date;
}

export interface QueueItem {
  id: string;
  kind: FounderQueueKind;
  subject: string;
  /** As stored; the kind's own schema says what it holds. */
  evidence: unknown;
  urgent: boolean;
  openedAt: Date;
  /** What the rule decides, and when, if no founder has. */
  rule: { decision: string; at: Date } | null;
  /** Null while the item is open. */
  outcome: QueueOutcome | null;
}

interface ItemRow {
  id: string;
  kind: FounderQueueKind;
  subject: string;
  evidence: unknown;
  urgent: boolean;
  created_at: Date;
  default_action: string | null;
  default_at: Date | null;
  status: 'open' | 'resolved' | 'defaulted' | 'cleared';
  resolution: string | null;
  resolved_at: Date | null;
  resolver_email: string | null;
}

/** A resolution is the decision's name, and its choice after a colon when it asks one. */
const resolutionOf = (decision: string, choice: string | null) =>
  choice === null ? decision : `${decision}:${choice}`;

const DECIDED_BY = { resolved: 'founder', defaulted: 'rule', cleared: 'itself' } as const;

const toItem = (row: ItemRow): QueueItem => {
  const [decision = '', choice = null] = (row.resolution ?? '').split(':');
  return {
    id: row.id,
    kind: row.kind,
    subject: row.subject,
    evidence: row.evidence,
    urgent: row.urgent,
    openedAt: row.created_at,
    rule:
      row.default_action && row.default_at
        ? { decision: row.default_action, at: row.default_at }
        : null,
    outcome:
      row.status === 'open' || !row.resolved_at
        ? null
        : {
            by: DECIDED_BY[row.status],
            founderEmail: row.resolver_email,
            decision,
            choice,
            at: row.resolved_at,
          },
  };
};

/** The columns of an item, with its founder's address. */
const itemColumns = (sql: Sql) => sql`
  q.id, q.kind, q.subject, q.evidence, q.urgent, q.created_at, q.default_action, q.default_at,
  q.status, q.resolution, q.resolved_at,
  (SELECT u.email FROM users u WHERE u.id = q.resolved_by AND u.deleted_at IS NULL)
    AS resolver_email
`;

/** The kind and ID in a subject: 'refund:<id>'. */
const splitSubject = (subject: string): [string, string] => {
  const colon = subject.indexOf(':');
  return [subject.slice(0, colon), subject.slice(colon + 1)];
};

/**
 * What an item's kind reads at this moment, as a founder opens it (`QueueKind.detail`): it goes
 * before the evidence the item holds. Nothing for a kind that keeps all of it there.
 */
export async function liveEvidence(
  sources: DetailSources,
  item: Pick<QueueItem, 'kind' | 'subject'>,
  kinds: QueueKinds = QUEUE_KINDS,
): Promise<EvidenceSection[]> {
  return (await kinds[item.kind].detail?.(sources, splitSubject(item.subject)[1])) ?? [];
}

/** How far there is to read about an item now (`QueueKind.readUpTo`); null for most kinds. */
export const readUpTo = async (
  sql: Sql,
  item: Pick<QueueItem, 'kind' | 'subject'>,
  kinds: QueueKinds = QUEUE_KINDS,
): Promise<string | null> =>
  (await kinds[item.kind].readUpTo?.(sql, splitSubject(item.subject)[1])) ?? null;

/**
 * What a founder starts the email from that a decision on this item sends (`QueueDecision.letter`),
 * by the decision's name; null when no decision sends one, or nobody is left to write to.
 */
export async function letterStart(
  sources: DetailSources,
  item: Pick<QueueItem, 'kind' | 'subject'>,
  founder: { id: string; now: Date },
  kinds: QueueKinds = QUEUE_KINDS,
): Promise<{ decision: string; start: LetterStart } | null> {
  for (const [decision, { letter }] of Object.entries(kinds[item.kind].decisions)) {
    const start = await letter?.(sources, splitSubject(item.subject)[1], founder);
    if (start) return { decision, start };
  }
  return null;
}

export type QueueErrorCode =
  /** No item with this ID. */
  | 'not_found'
  /** Someone, or the rule, decided first. */
  | 'already_decided'
  /** The kind has no such decision. */
  | 'unknown_decision'
  | 'reason_needed'
  | 'choice_needed'
  /** The decision sends an email that the founder writes, and there was none. */
  | 'letter_needed'
  /** There is more to read than the founder had seen (`QueueKind.readUpTo`). */
  | 'more_to_read';

/** A decision the queue does not take; nothing was changed. */
export class QueueError extends Error {
  constructor(
    readonly code: QueueErrorCode,
    message: string,
    /** For `already_decided`: what was decided. */
    readonly outcome: QueueOutcome | null = null,
  ) {
    super(message);
    this.name = 'QueueError';
  }
}

export interface OpenedItem {
  id: string;
  /** False when the item was there already. */
  opened: boolean;
}

/**
 * Opens an item, in the caller's transaction, unless one about the same subject is open already
 * (or, for a kind whose subject is one event, was ever opened): then that one is returned and
 * nothing changes, so a job that runs twice opens one. The deadline and the urgent mark come from
 * the kind's own rules.
 */
export async function openQueueItem<K extends FounderQueueKind>(
  sql: Sql,
  item: { kind: K; subject: string; evidence: QueueEvidence[K]; now: Date },
  kinds: QueueKinds = QUEUE_KINDS,
): Promise<OpenedItem> {
  const kind: QueueKind = kinds[item.kind];
  const [prefix, id] = splitSubject(item.subject);
  if (!kind.subjects.includes(prefix) || id === '') {
    throw new Error(`a ${item.kind} item cannot be about "${prefix}"`);
  }
  const evidence = kind.evidence.parse(jsonbSafe(item.evidence)) as postgres.JSONValue;
  const days = kind.rule?.days(evidence) ?? null;
  const due = days === null ? null : new Date(item.now.getTime() + days * 24 * 3600 * 1000);
  // Two tries: an open item can be decided between the insert that met it and the read after it.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const [created] = await sql<{ id: string }[]>`
      INSERT INTO founder_queue_items
        (kind, subject, evidence, urgent, default_action, default_at, created_at)
      SELECT ${item.kind}, ${item.subject}, ${sql.json(evidence)}, ${kind.urgent(evidence)},
             ${due ? (kind.rule?.decision ?? null) : null}, ${due}::timestamptz, ${item.now}
      WHERE ${!kind.once} OR NOT EXISTS (
        SELECT 1 FROM founder_queue_items WHERE kind = ${item.kind} AND subject = ${item.subject}
      )
      ON CONFLICT (kind, subject) WHERE status = 'open' DO NOTHING
      RETURNING id
    `;
    if (created) return { id: created.id, opened: true };
    const [existing] = await sql<{ id: string }[]>`
      SELECT id FROM founder_queue_items
      WHERE kind = ${item.kind} AND subject = ${item.subject} AND (status = 'open' OR ${kind.once})
      ORDER BY (status = 'open') DESC, created_at DESC
      LIMIT 1
    `;
    if (existing) return { id: existing.id, opened: false };
  }
  throw new Error('the queue item was neither opened nor found');
}

/** Locks an item for a decision, or null. `skip` leaves one that is being decided alone. */
async function lockItem(
  tx: postgres.TransactionSql,
  id: string,
  skip = false,
): Promise<QueueItem | null> {
  const [row] = await tx<ItemRow[]>`
    SELECT ${itemColumns(tx)} FROM founder_queue_items q WHERE q.id = ${id}
    FOR UPDATE OF q ${skip ? tx`SKIP LOCKED` : tx``}
  `;
  return row ? toItem(row) : null;
}

/** Records the decision on the locked row, then does what it says, all in the caller's transaction. */
async function decide(
  tx: postgres.TransactionSql,
  item: QueueItem,
  decision: {
    name: string;
    does: QueueDecision<unknown>;
    choice: string | null;
    letter?: LetterToSend | null;
    reason?: string | null;
  },
  by: { founderId: string | null; at: Date },
) {
  const resolution = resolutionOf(decision.name, decision.choice);
  // The row first: the database refuses anyone but a live founder before anything else changes.
  await tx`
    UPDATE founder_queue_items
    SET status = ${by.founderId ? 'resolved' : 'defaulted'}, resolution = ${resolution},
        resolved_by = ${by.founderId}, resolved_at = ${by.at}
    WHERE id = ${item.id}
  `;
  const changed = await decision.does.apply?.({
    tx,
    itemId: item.id,
    subject: item.subject,
    subjectId: splitSubject(item.subject)[1],
    evidence: item.evidence,
    choice: decision.choice,
    founderId: by.founderId,
    letter: decision.letter ?? null,
    reason: decision.reason ?? null,
    now: by.at,
    openHold: async (hold) => {
      await openQueueItem(tx, { kind: 'payee_hold', ...hold, now: by.at });
    },
  });
  return {
    before: { status: 'open' },
    after: {
      status: by.founderId ? 'resolved' : 'defaulted',
      kind: item.kind,
      subject: item.subject,
      decision: decision.name,
      ...(decision.choice === null ? {} : { choice: decision.choice }),
      ...changed,
    },
    at: by.at,
  };
}

export interface FounderDecision {
  founderId: string;
  /** The decision's name, from the kind's own list. */
  decision: string;
  /** The answer, for a decision that asks a question. */
  choice?: string | null;
  /** The email, for a decision that sends one. */
  letter?: LetterToSend | null;
  reason?: string | null;
  /**
   * How far they had read (`readUpTo`), for a kind that goes on while its item is open; left out,
   * nobody asks.
   */
  readUpTo?: string;
  now?: Date;
}

/**
 * Decides an item as a founder, audited, in one transaction with whatever the decision changes.
 * Throws a `QueueError` when the item was decided before (by anyone, or by its rule): the first
 * decision stands and the second is told what it was. Throws `DecisionRefused` when what the
 * decision depends on no longer allows it; the item then stays open.
 */
export async function decideQueueItem(
  sql: postgres.Sql,
  id: string,
  input: FounderDecision,
  kinds: QueueKinds = QUEUE_KINDS,
): Promise<QueueOutcome> {
  if (!isUuid(id)) throw new QueueError('not_found', 'no such queue item');
  const reason = input.reason?.trim() || null;
  const choice = input.choice ?? null;
  return withAudit(
    sql,
    {
      actor: `founder:${input.founderId}`,
      action: 'founder_queue.decide',
      entity: `founder_queue_item:${id}`,
      reason,
      ...(input.now ? { now: input.now } : {}),
    },
    async (tx, now) => {
      const item = await lockItem(tx, id);
      if (!item) throw new QueueError('not_found', 'no such queue item');
      if (item.outcome) {
        throw new QueueError('already_decided', 'this item was decided already', item.outcome);
      }
      const { decisions } = kinds[item.kind];
      const does = Object.hasOwn(decisions, input.decision) ? decisions[input.decision] : undefined;
      if (!does || does.elsewhere) {
        throw new QueueError('unknown_decision', 'this item offers no such decision');
      }
      if (does.reason === 'required' && !reason) {
        throw new QueueError('reason_needed', 'this decision needs a reason');
      }
      if (does.choice ? !does.choice.options.some((o) => o.value === choice) : choice !== null) {
        throw new QueueError('choice_needed', 'this decision needs one of its own answers');
      }
      if (Boolean(does.letter) !== Boolean(input.letter)) {
        throw new QueueError('letter_needed', 'only a decision that sends an email comes with one');
      }
      const { readUpTo } = kinds[item.kind];
      if (readUpTo && input.readUpTo !== undefined) {
        const there = await readUpTo(tx, splitSubject(item.subject)[1]);
        if (there !== input.readUpTo) {
          throw new QueueError('more_to_read', 'there is more to read than the founder had seen');
        }
      }
      // A server whose clock is behind still decides after the item was opened.
      const at = now > item.openedAt ? now : item.openedAt;
      const change = await decide(
        tx,
        item,
        { name: input.decision, does, choice, letter: input.letter ?? null, reason },
        { founderId: input.founderId, at },
      );
      const [decided] = await tx<ItemRow[]>`
        SELECT ${itemColumns(tx)} FROM founder_queue_items q WHERE q.id = ${id}
      `;
      const outcome = decided ? toItem(decided).outcome : null;
      if (!outcome) throw new Error('the decision was not recorded');
      return { ...change, result: outcome };
    },
  );
}

/**
 * Decides whatever is open about these subjects, in the transaction of something that a founder has
 * done elsewhere in the console and that settles it.
 */
export async function settleQueueItems(
  tx: postgres.TransactionSql,
  settled: {
    kind: FounderQueueKind;
    subjects: readonly string[];
    decision: string;
    founderId: string;
    now: Date;
  },
  kinds: QueueKinds = QUEUE_KINDS,
): Promise<void> {
  const { kind, subjects, decision, founderId, now } = settled;
  const does = kinds[kind].decisions[decision];
  if (!does) throw new Error(`a ${kind} item has no decision "${decision}"`);
  const rows = await tx<ItemRow[]>`
    SELECT ${itemColumns(tx)} FROM founder_queue_items q
    WHERE q.kind = ${kind} AND q.subject = ANY (${[...subjects]}) AND q.status = 'open'
    ORDER BY q.id FOR UPDATE OF q
  `;
  for (const item of rows.map(toItem)) {
    const at = now > item.openedAt ? now : item.openedAt;
    const { before, after } = await decide(
      tx,
      item,
      { name: decision, does, choice: null },
      { founderId, at },
    );
    const entity = `founder_queue_item:${item.id}`;
    const actor = `founder:${founderId}`;
    await writeAudit(tx, { actor, action: 'founder_queue.decide', entity, before, after }, at);
  }
}

/**
 * Closes an item because what it is about is right again, audited. Only what was found by comparing the
 * books ends like this: a ledger check, and what one side had alone (0220). False when somebody has
 * decided it, or does at this moment: then it is theirs.
 */
export function clearQueueItem(
  sql: postgres.Sql,
  id: string,
  { actor, reason, now }: { actor: string; reason: string; now: Date },
): Promise<boolean> {
  const entry = { actor, action: 'founder_queue.clear', entity: `founder_queue_item:${id}` };
  return withAudit(sql, { ...entry, reason, now }, async (tx) => {
    const item = await lockItem(tx, id, true);
    if (!item || item.outcome) return { before: null, after: null, result: false, unchanged: true };
    const at = now > item.openedAt ? now : item.openedAt;
    await tx`
      UPDATE founder_queue_items SET status = 'cleared', resolution = ${CLEARED}, resolved_at = ${at}
      WHERE id = ${id}
    `;
    const { kind, subject } = item;
    return {
      ...{ before: { status: 'open' }, after: { status: 'cleared', kind, subject } },
      ...{ result: true, at },
    };
  });
}

export interface RuleDecision {
  id: string;
  kind: FounderQueueKind;
  /** The decision the rule made, or null when the rule no longer applied and was withdrawn. */
  decision: string | null;
}

/** Decides one due item by its rule, or withdraws a rule that no longer applies. */
async function applyRule(
  sql: postgres.Sql,
  due: QueueItem,
  now: Date,
  kinds: QueueKinds,
): Promise<RuleDecision | null> {
  const subjectId = splitSubject(due.subject)[1];
  const kind = kinds[due.kind];
  const entity = `founder_queue_item:${due.id}`;
  const blocked = (db: Sql) =>
    kind.rule ? kind.rule.blocked(db, subjectId) : Promise.resolve('its rule is gone');
  const stillDue = async (tx: postgres.TransactionSql) => {
    // An item a founder is deciding at this moment is theirs; the next run looks again.
    const item = await lockItem(tx, due.id, true);
    return item && !item.outcome && item.rule && item.rule.at <= now ? item : null;
  };
  const unchanged = { before: null, after: null, result: null, unchanged: true };

  const why = await blocked(sql);
  if (why !== null) {
    return withAudit<RuleDecision | null>(
      sql,
      {
        actor: QUEUE_RULE_ACTOR,
        action: 'founder_queue.withdraw_default',
        entity,
        reason: why,
        now,
      },
      async (tx) => {
        const item = await stillDue(tx);
        if (!item?.rule) return unchanged;
        await tx`
          UPDATE founder_queue_items SET default_action = NULL, default_at = NULL WHERE id = ${item.id}
        `;
        return {
          before: { default: item.rule.decision },
          after: { default: null },
          result: { id: item.id, kind: item.kind, decision: null },
        };
      },
    );
  }
  return withAudit<RuleDecision | null>(
    sql,
    {
      actor: QUEUE_RULE_ACTOR,
      action: 'founder_queue.default',
      entity,
      reason: `No founder decided by ${due.rule?.at.toISOString() ?? now.toISOString()}`,
      now,
    },
    async (tx) => {
      const item = await stillDue(tx);
      // Blocked since the look above: the next run withdraws the rule, and says why.
      if (!item?.rule || (await blocked(tx)) !== null) return unchanged;
      const does = kind.decisions[item.rule.decision];
      if (!does) throw new Error(`a ${item.kind} item has no decision "${item.rule.decision}"`);
      const change = await decide(
        tx,
        item,
        { name: item.rule.decision, does, choice: null },
        { founderId: null, at: now },
      );
      return { ...change, result: { id: item.id, kind: item.kind, decision: item.rule.decision } };
    },
  );
}

/**
 * Decides every item whose deadline has passed by its own rule, oldest deadline first, each in its
 * own transaction, so one that fails holds up no other. A rule that no longer applies (a fraud flag
 * arrived since) is withdrawn instead, and the item waits for a founder.
 */
export async function applyQueueRules(
  sql: postgres.Sql,
  now: Date,
  options: { limit?: number; kinds?: QueueKinds } = {},
): Promise<{ decided: RuleDecision[]; failures: unknown[] }> {
  const due = await sql<ItemRow[]>`
    SELECT ${itemColumns(sql)} FROM founder_queue_items q
    WHERE q.status = 'open' AND q.default_at <= ${now}
    ORDER BY q.default_at, q.id LIMIT ${options.limit ?? 100}
  `;
  const decided: RuleDecision[] = [];
  const failures: unknown[] = [];
  for (const row of due) {
    try {
      const result = await applyRule(sql, toItem(row), now, options.kinds ?? QUEUE_KINDS);
      if (result) decided.push(result);
    } catch (error) {
      failures.push(error);
    }
  }
  return { decided, failures };
}

/**
 * The items waiting for a founder: urgent ones first, then the nearest deadline, then the oldest.
 * `total` counts them all, whatever the limit. Of some `kinds` only, if said.
 */
export async function openQueueItems(
  sql: postgres.Sql,
  options: { limit?: number; kinds?: readonly FounderQueueKind[] } = {},
): Promise<{ items: QueueItem[]; total: number }> {
  const waiting = options.kinds
    ? sql`q.status = 'open' AND q.kind = ANY (${[...options.kinds]}::text[])`
    : sql`q.status = 'open'`;
  const [rows, [count]] = await Promise.all([
    sql<ItemRow[]>`
      SELECT ${itemColumns(sql)} FROM founder_queue_items q WHERE ${waiting}
      ORDER BY q.urgent DESC, q.default_at NULLS LAST, q.created_at, q.id
      LIMIT ${options.limit ?? 100}
    `,
    sql<{ total: number }[]>`
      SELECT count(*)::int AS total FROM founder_queue_items q WHERE ${waiting}
    `,
  ]);
  return { items: rows.map(toItem), total: count?.total ?? 0 };
}

/** Decided items, the latest decision first; `before` (an item's ID) pages back from that one. */
export async function decidedQueueItems(
  sql: postgres.Sql,
  options: { limit?: number; before?: string } = {},
): Promise<QueueItem[]> {
  const before = options.before && isUuid(options.before) ? options.before : null;
  const rows = await sql<ItemRow[]>`
    SELECT ${itemColumns(sql)} FROM founder_queue_items q
    WHERE q.status <> 'open'
      AND (${before}::uuid IS NULL OR (q.resolved_at, q.id) < (
        SELECT b.resolved_at, b.id FROM founder_queue_items b WHERE b.id = ${before}::uuid
      ))
    ORDER BY q.resolved_at DESC, q.id DESC
    LIMIT ${options.limit ?? 50}
  `;
  return rows.map(toItem);
}

export interface QueueItemDetail extends QueueItem {
  /** Why the founder decided as they did, or what the rule waited for. */
  reason: string | null;
  /** Why the item has lost its rule, when it has. */
  withdrawn: string | null;
}

/** One item with the reasons the audit log holds for it, or null. */
export async function getQueueItem(sql: postgres.Sql, id: string): Promise<QueueItemDetail | null> {
  if (!isUuid(id)) return null;
  const [row] = await sql<(ItemRow & { reason: string | null; withdrawn: string | null })[]>`
    SELECT ${itemColumns(sql)},
      (SELECT a.reason FROM audit_log a
       WHERE a.entity = 'founder_queue_item:' || q.id::text
         AND a.action IN ('founder_queue.decide', 'founder_queue.default')
       ORDER BY a.at DESC, a.id DESC LIMIT 1) AS reason,
      (SELECT a.reason FROM audit_log a
       WHERE a.entity = 'founder_queue_item:' || q.id::text
         AND a.action = 'founder_queue.withdraw_default'
       ORDER BY a.at DESC, a.id DESC LIMIT 1) AS withdrawn
    FROM founder_queue_items q WHERE q.id = ${id}
  `;
  return row ? { ...toItem(row), reason: row.reason, withdrawn: row.withdrawn } : null;
}

/** The open items founders are told about at once (14.2: legal and press replies). */
export async function urgentQueueItems(sql: postgres.Sql): Promise<QueueItem[]> {
  const rows = await sql<ItemRow[]>`
    SELECT ${itemColumns(sql)} FROM founder_queue_items q
    WHERE q.status = 'open' AND q.urgent ORDER BY q.created_at, q.id LIMIT 100
  `;
  return rows.map(toItem);
}

/** An item's line in the queue: evidence an older version stored may no longer read as its kind. */
export function queueItemTitle(item: QueueItem, kinds: QueueKinds = QUEUE_KINDS): string {
  const kind = kinds[item.kind];
  return kind.evidence.safeParse(item.evidence).success ? kind.title(item.evidence) : kind.label;
}

export interface QueueDigest {
  /** Items waiting, all kinds together. */
  open: number;
  /** Waiting items per kind, the largest first. */
  kinds: { label: string; count: number }[];
  /** What the rules decide if nobody does, per kind: how many items, and when the first is due. */
  next: { label: string; decision: string; count: number; at: Date }[];
  /** What the rules decided since the last digest. */
  decided: { label: string; done: string; count: number }[];
}

/** What the weekly digest says (P36 part 3): counts and dates only, never what an item is about. */
export async function queueDigest(
  sql: postgres.Sql,
  since: Date,
  kinds: QueueKinds = QUEUE_KINDS,
): Promise<QueueDigest> {
  const [open, next, decided] = await Promise.all([
    sql<{ kind: FounderQueueKind; count: number }[]>`
      SELECT kind, count(*)::int AS count FROM founder_queue_items WHERE status = 'open'
      GROUP BY kind ORDER BY count(*) DESC, kind
    `,
    sql<{ kind: FounderQueueKind; default_action: string; count: number; first_at: Date }[]>`
      SELECT kind, default_action, count(*)::int AS count, min(default_at) AS first_at
      FROM founder_queue_items WHERE status = 'open' AND default_at IS NOT NULL
      GROUP BY kind, default_action ORDER BY min(default_at), kind
    `,
    sql<{ kind: FounderQueueKind; resolution: string; count: number }[]>`
      SELECT kind, resolution, count(*)::int AS count FROM founder_queue_items
      WHERE status = 'defaulted' AND resolved_at > ${since}
      GROUP BY kind, resolution ORDER BY count(*) DESC, kind, resolution
    `,
  ]);
  const said = (kind: FounderQueueKind, decision: string, what: 'label' | 'done') =>
    kinds[kind].decisions[decision]?.[what] ?? decision;
  return {
    open: open.reduce((sum, row) => sum + row.count, 0),
    kinds: open.map((row) => ({ label: kinds[row.kind].label, count: row.count })),
    next: next.map((row) => ({
      label: kinds[row.kind].label,
      decision: said(row.kind, row.default_action, 'label'),
      count: row.count,
      at: row.first_at,
    })),
    decided: decided.map((row) => ({
      label: kinds[row.kind].label,
      done: said(row.kind, row.resolution, 'done'),
      count: row.count,
    })),
  };
}

/** The digest due at `now`: the latest Monday 07:00 UTC, and the Monday it belongs to. */
export function digestWeek(now: Date): { week: string; at: Date } {
  const at = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), FOUNDER_DIGEST.hourUtc),
  );
  const isoWeekday = at.getUTCDay() === 0 ? 7 : at.getUTCDay();
  at.setUTCDate(at.getUTCDate() - ((isoWeekday - FOUNDER_DIGEST.isoWeekday + 7) % 7));
  if (at > now) at.setUTCDate(at.getUTCDate() - 7);
  return { week: at.toISOString().slice(0, 10), at };
}

/**
 * The founders this week's digest has not reached: live, and already founders when it was due, so
 * a new founder's first digest is the next one.
 */
export async function foundersAwaitingDigest(
  sql: postgres.Sql,
  digest: { week: string; at: Date },
): Promise<{ founderId: string; email: string }[]> {
  const rows = await sql<{ user_id: string; email: string }[]>`
    SELECT f.user_id, u.email FROM founders f JOIN users u ON u.id = f.user_id
    WHERE u.deleted_at IS NULL AND f.added_at <= ${digest.at}
      AND NOT EXISTS (
        SELECT 1 FROM founder_digests d WHERE d.week = ${digest.week} AND d.founder_id = f.user_id
      )
    ORDER BY u.email
  `;
  return rows.map((row) => ({ founderId: row.user_id, email: row.email }));
}

/** Records that a founder's digest for the week went out, or never can. */
export async function recordFounderDigest(
  sql: postgres.Sql,
  digest: { week: string; founderId: string; outcome: 'sent' | 'unreachable'; now: Date },
): Promise<void> {
  await sql`
    INSERT INTO founder_digests (week, founder_id, outcome, recorded_at)
    VALUES (${digest.week}, ${digest.founderId}, ${digest.outcome}, ${digest.now})
    ON CONFLICT (week, founder_id) DO NOTHING
  `;
}
