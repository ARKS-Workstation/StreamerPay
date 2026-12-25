import { uuidv7 } from '@sp/domain';
import type postgres from 'postgres';

import type { LEDGER_ACCOUNT_TYPES, LEDGER_GROUP_KINDS, LEDGER_LINES } from './schema/ledger';

export type LedgerGroupKind = (typeof LEDGER_GROUP_KINDS)[number];
export type LedgerAccountType = (typeof LEDGER_ACCOUNT_TYPES)[number];
export type LedgerLineName = (typeof LEDGER_LINES)[number];

/** One line to post. Amounts are signed bigint cents. */
export interface NewLedgerLine {
  accountType: LedgerAccountType;
  /** The creator or publisher; omit for the platform and company accounts. */
  accountId?: string;
  line: LedgerLineName;
  amountCents: bigint;
  availableAt: Date;
  /** Defaults to the group's order. */
  orderId?: string;
  reversesEntryId?: string;
  /** The line this one is computed from: an earlier line in the same group, by index... */
  sourceIndex?: number;
  /** ...or a line already in the ledger. */
  sourceEntryId?: string;
}

export interface LedgerGroupInput {
  /** For example `alloc:<order_id>`; a repeat returns the existing group (plan 5.2 step 10). */
  key: string;
  kind: LedgerGroupKind;
  orderId?: string;
  lines: readonly NewLedgerLine[];
}

export interface StoredLedgerLine {
  id: string;
  position: number;
  orderId: string | null;
  accountType: LedgerAccountType;
  accountId: string | null;
  line: LedgerLineName;
  amountCents: bigint;
  reversesEntryId: string | null;
  sourceEntryId: string | null;
  availableAt: Date;
}

export interface LedgerGroupResult {
  /** False when the key had already been posted: nothing new was written. */
  created: boolean;
  groupId: string;
  entries: StoredLedgerLine[];
}

/** A key was reused for different lines: a bug, never a harmless retry. */
export class IdempotencyConflictError extends Error {
  constructor(key: string) {
    super(`Ledger key ${key} was already posted with different lines`);
    this.name = 'IdempotencyConflictError';
  }
}

interface EntryRow {
  id: string;
  position: number;
  order_id: string | null;
  account_type: LedgerAccountType;
  account_id: string | null;
  line: LedgerLineName;
  amount_cents: string;
  reverses_entry_id: string | null;
  source_entry_id: string | null;
  available_at: Date;
}

function toStored(row: EntryRow): StoredLedgerLine {
  return {
    id: row.id,
    position: row.position,
    orderId: row.order_id,
    accountType: row.account_type,
    accountId: row.account_id,
    line: row.line,
    amountCents: BigInt(row.amount_cents),
    reversesEntryId: row.reverses_entry_id,
    sourceEntryId: row.source_entry_id,
    availableAt: row.available_at,
  };
}

/** What a repeat must match: the same kind, order and lines in the same order. */
function sameContent(
  input: LedgerGroupInput,
  group: { kind: string; order_id: string | null },
  entries: StoredLedgerLine[],
): boolean {
  if (group.kind !== input.kind || group.order_id !== (input.orderId ?? null)) return false;
  if (entries.length !== input.lines.length) return false;
  return input.lines.every((line, i) => {
    const stored = entries[i];
    return (
      stored !== undefined &&
      stored.accountType === line.accountType &&
      stored.accountId === (line.accountId ?? null) &&
      stored.line === line.line &&
      stored.amountCents === line.amountCents &&
      stored.reversesEntryId === (line.reversesEntryId ?? null)
    );
  });
}

/**
 * Posts a group of ledger lines once. Run it inside the transaction that does the rest of the
 * business change (plan 3.3). When the key was already posted it writes nothing and returns the
 * existing group, so a retried job or a duplicated webhook cannot post twice (AT-11); if the
 * earlier post had different lines it throws, because that is a bug, not a retry.
 */
export async function insertEntryGroup(
  tx: postgres.TransactionSql,
  input: LedgerGroupInput,
): Promise<LedgerGroupResult> {
  if (input.lines.length === 0) throw new Error('A ledger group needs at least one line');

  const groupId = uuidv7();
  const created = await tx<{ id: string }[]>`
    INSERT INTO ledger_entry_groups (id, idempotency_key, kind, order_id)
    VALUES (${groupId}, ${input.key}, ${input.kind}, ${input.orderId ?? null})
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id
  `;

  if (created.length === 0) {
    const [group] = await tx<{ id: string; kind: string; order_id: string | null }[]>`
      SELECT id, kind, order_id FROM ledger_entry_groups WHERE idempotency_key = ${input.key}
    `;
    if (!group) throw new Error(`Ledger key ${input.key} conflicted but no group was found`);
    const rows = await tx<EntryRow[]>`
      SELECT id, position, order_id, account_type, account_id, line, amount_cents,
             reverses_entry_id, source_entry_id, available_at
      FROM ledger_entries WHERE entry_group_id = ${group.id} ORDER BY position
    `;
    const entries = rows.map(toStored);
    if (!sameContent(input, group, entries)) throw new IdempotencyConflictError(input.key);
    return { created: false, groupId: group.id, entries };
  }

  const ids = input.lines.map(() => uuidv7());
  const rows = input.lines.map((line, position) => {
    let source: string | null = line.sourceEntryId ?? null;
    if (line.sourceIndex !== undefined) {
      const sourceId = ids[line.sourceIndex];
      if (sourceId === undefined || line.sourceIndex >= position) {
        throw new Error(
          `Line ${position} has sourceIndex ${line.sourceIndex}: it must point at an earlier line`,
        );
      }
      source = sourceId;
    }
    return {
      id: ids[position] ?? uuidv7(),
      entry_group_id: groupId,
      position,
      order_id: line.orderId ?? input.orderId ?? null,
      account_type: line.accountType,
      account_id: line.accountId ?? null,
      line: line.line,
      amount_cents: line.amountCents.toString(),
      reverses_entry_id: line.reversesEntryId ?? null,
      source_entry_id: source,
      available_at: line.availableAt,
    };
  });

  const inserted = await tx<EntryRow[]>`
    INSERT INTO ledger_entries ${tx(rows)}
    RETURNING id, position, order_id, account_type, account_id, line, amount_cents,
              reverses_entry_id, source_entry_id, available_at
  `;
  return {
    created: true,
    groupId,
    entries: inserted.map(toStored).sort((a, b) => a.position - b.position),
  };
}

/**
 * A key that no posting has. The same cause can come twice, such as a dispute that is opened again
 * after we won it. Nobody else posts for an order that the caller holds.
 */
export async function unusedKey(tx: postgres.TransactionSql, key: string): Promise<string> {
  for (let nth = 1; ; nth += 1) {
    const name = nth === 1 ? key : `${key}:${nth}`;
    const [used] = await tx`SELECT 1 FROM ledger_entry_groups WHERE idempotency_key = ${name}`;
    if (!used) return name;
  }
}

/** A streamer's figures for message slots (`{{pending_total}}`, `{{sales_count}}`; plan 11.5). */
export interface CreatorLedgerFigures {
  /** Their lines still inside the refund window (plan 5.6 Pending), net of any reversal. */
  pendingCents: bigint;
  /** Their credited sales, less those whose commission was reversed in full. */
  salesCount: number;
}

/**
 * Reads a streamer's figures from the ledger at `now`. Pending is every line on their account
 * whose `available_at` is still ahead: commissions and referral shares inside their refund window
 * (a boost clears when it is posted, plan 5.3), with the reversals that point back into the window
 * (a reversal takes the later of now and its line's date, plan 5.5). A sale counts while its commission, followed through every reversal and reinstatement,
 * is still above zero.
 */
export async function creatorLedgerFigures(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<CreatorLedgerFigures> {
  const [pending] = await sql<{ cents: string }[]>`
    SELECT coalesce(sum(amount_cents), 0)::text AS cents
    FROM ledger_entries
    WHERE account_type = 'creator' AND account_id = ${creatorId} AND available_at > ${now}
  `;
  const [sales] = await sql<{ count: number }[]>`
    WITH RECURSIVE chain AS (
      SELECT id AS sale, id, amount_cents
      FROM ledger_entries
      WHERE account_type = 'creator' AND account_id = ${creatorId} AND line = 'commission'
      UNION ALL
      SELECT chain.sale, e.id, e.amount_cents
      FROM ledger_entries e JOIN chain ON e.reverses_entry_id = chain.id
      WHERE e.account_type = 'creator' AND e.account_id = ${creatorId}
    )
    SELECT count(*)::int AS count
    FROM (SELECT sale FROM chain GROUP BY sale HAVING sum(amount_cents) > 0) AS standing
  `;
  return { pendingCents: BigInt(pending?.cents ?? '0'), salesCount: sales?.count ?? 0 };
}
