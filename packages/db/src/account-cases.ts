import {
  caseLook,
  caseStep,
  fixOver,
  isUuid,
  mayWaitLonger,
  REINSTATED_FOR,
  reviewLimit,
  uuidv7,
  type AnnouncedClosing,
  type ClosingReason,
  type NoticeText,
  type ReinstateReason,
  type ReviewWait,
  type SuspensionReason,
} from '@sp/domain';
import type postgres from 'postgres';

import {
  AccountChangeError,
  changeAccount,
  founderActor,
  type AccountChange,
  type AccountStatus,
} from './account-change';
import { withAudit } from './audit';
import { caseSubjects, readCases, type CreatorCase } from './case-record';
import { closeForStreamer, holdStreamers } from './closing';
import { openQueueItem, settleQueueItems } from './founder-queue';
import { payoutHolds, placeHold, releaseHold } from './holds';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';

/**
 * What founders do about a streamer's account (plan 14.2; Creator Terms 3.7, 27.5 to 27.14 and 30):
 * warn them and give them time to fix it, suspend, keep to the days of a review, close, and let
 * somebody come back. Whoever it is about is told in the same transaction, and nothing here happens
 * by itself (27.1): a job only brings the cases that wait for somebody into the founders' queue.
 *
 * A suspension holds their payouts. Once its review is over they go on, whether the account comes
 * back or not (27.10); what was part of a fraud is held order by order (plan 13).
 */

/** A founder's step in a case, and what it says to the streamer. */
type CaseChange = AccountChange & { notice: NoticeText };

/** What is true of an account when a step is done. */
export interface AccountState {
  suspended: boolean;
  closed: boolean;
  /** Something other than a suspension still keeps their payouts back. */
  held: boolean;
}

/** The same, with a notice whose words depend on where the step leaves the account. */
type SettlingChange = AccountChange & { notice: (state: AccountState) => NoticeText };

/** Puts the open items of these cases on hold for this transaction. */
const holdItems = (tx: postgres.TransactionSql, caseIds: readonly string[]) => tx`
  SELECT FROM founder_queue_items
  WHERE kind = 'account_case' AND status = 'open'
    AND subject = ANY (${caseIds.flatMap((id) => Object.values(caseSubjects(id)))})
  ORDER BY id FOR UPDATE
`;

/**
 * Holds an open case of this account. Its items in the queue come first: a founder who decides one
 * of them there holds that, and then wants the case.
 */
async function holdCase(
  tx: postgres.TransactionSql,
  creatorId: string,
  caseId: string,
): Promise<CreatorCase> {
  if (!isUuid(caseId)) throw new AccountChangeError('changed');
  await holdItems(tx, [caseId]);
  await tx`SELECT FROM account_cases WHERE id = ${caseId} FOR UPDATE`;
  const [one] = await readCases(
    tx,
    tx`k.id = ${caseId} AND k.creator_id = ${creatorId} AND k.ended_at IS NULL`,
  );
  if (!one) throw new AccountChangeError('changed');
  return one;
}

/** Whatever the queue held about these cases is done: a founder has just dealt with them. */
const settle = (
  tx: postgres.TransactionSql,
  caseIds: readonly string[],
  { founderId, now }: Pick<AccountChange, 'founderId' | 'now'>,
) =>
  settleQueueItems(tx, {
    kind: 'account_case',
    subjects: caseIds.flatMap((id) => Object.values(caseSubjects(id))),
    decision: 'looked',
    founderId,
    now,
  });

const tell = async (
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  { creatorId, requestId, now }: AccountChange,
  key: string,
  notice: NoticeText,
  to?: string | null,
): Promise<string> =>
  (await tellCreator(tx, queue, { creatorId, notice, key, to: to ?? null, requestId, now })).id;

async function accountState(tx: postgres.TransactionSql, creatorId: string): Promise<AccountState> {
  const [creator] = await tx<{ status: AccountStatus }[]>`
    SELECT status FROM creators WHERE id = ${creatorId}
  `;
  const holds = await payoutHolds(tx, creatorId);
  return {
    suspended: creator?.status === 'suspended',
    closed: creator?.status === 'closed',
    held: holds.some(({ reason }) => reason !== 'suspension'),
  };
}

const payoutHold = ({ founderId, now }: AccountChange) => ({
  reason: 'suspension' as const,
  actor: founderActor(founderId),
  now,
});

/**
 * Asks a streamer to fix something (27.5): they have 14 days from the day the notice reaches them.
 * The same words a second time are a second press of the button, and nothing more goes out. Returns
 * the case.
 */
export function warnCreator(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: CaseChange & { problem: string },
): Promise<string> {
  const { creatorId, problem, notice, now } = change;
  return changeAccount(sql, change, 'creator.warn', async (tx, status) => {
    if (status === 'closed') throw new AccountChangeError('closed');
    if (status === 'suspended') throw new AccountChangeError('suspended_already');
    const [asked] = await tx<{ id: string }[]>`
      SELECT id FROM account_cases
      WHERE creator_id = ${creatorId} AND ended_at IS NULL AND problem = ${problem}
    `;
    if (asked) return { before: null, after: null, result: asked.id, unchanged: true };
    const id = uuidv7();
    const warningId = await tell(tx, queue, change, `case_warning:${id}`, notice);
    await tx`
      INSERT INTO account_cases (id, creator_id, opened_at, problem, warning_id, looked_at)
      VALUES (${id}, ${creatorId}, ${now}, ${problem}, ${warningId}, ${now})
    `;
    return { before: null, after: { case: id, notice: warningId }, result: id };
  });
}

/** Ends a warning: they fixed it, or we take it back. */
export function endWarning(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: CaseChange & { caseId: string; outcome: 'fixed' | 'dropped' },
): Promise<void> {
  const { creatorId, caseId, outcome, notice, now } = change;
  return changeAccount(sql, change, 'creator.warning_end', async (tx) => {
    const one = await holdCase(tx, creatorId, caseId);
    if (one.suspension || one.closing) throw new AccountChangeError('changed');
    await tx`
      UPDATE account_cases SET ended_at = ${now}, outcome = ${outcome}, looked_at = ${now}
      WHERE id = ${caseId}
    `;
    const told = await tell(tx, queue, change, `case_settled:${caseId}`, notice);
    await settle(tx, [caseId], change);
    return { before: null, after: { case: caseId, outcome, notice: told }, result: undefined };
  });
}

/** Whether they were asked to fix something before, and did: then a repeat needs no second warning (27.6). */
async function fixedBefore(tx: postgres.TransactionSql, creatorId: string): Promise<boolean> {
  const [before] = await tx`
    SELECT 1 FROM account_cases
    WHERE creator_id = ${creatorId} AND problem IS NOT NULL AND outcome IN ('fixed', 'lifted')
    LIMIT 1
  `;
  return before !== undefined;
}

/**
 * Suspends an account (27.6) and holds its payouts, from the warning `caseId` or by itself. What
 * they did not fix takes a warning whose days are over, or an earlier one that they fixed before
 * they did it again; fraud, the law and somebody's age do not wait. Returns the case.
 */
export function suspendCreator(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: CaseChange & {
    caseId: string | null;
    why: SuspensionReason;
    /** What it is based on; `withheld`: the notice says only that we keep details back (27.8). */
    facts: string;
    withheld: boolean;
  },
): Promise<string> {
  const { creatorId, founderId, caseId, why, facts, withheld, notice, now } = change;
  return changeAccount(sql, change, 'creator.suspend', async (tx, status) => {
    if (status === 'closed') throw new AccountChangeError('closed');
    if (status === 'suspended') throw new AccountChangeError('suspended_already');
    const warned = caseId === null ? null : await holdCase(tx, creatorId, caseId);
    if (warned && (!warned.warning || warned.suspension)) throw new AccountChangeError('changed');
    if (why === 'not_fixed') {
      if (!warned && !(await fixedBefore(tx, creatorId))) {
        throw new AccountChangeError('not_warned');
      }
      const over = warned?.warning && fixOver(warned.warning.delivery, now);
      if (warned && !(over && over <= now)) throw new AccountChangeError('too_early');
    }
    const id = warned?.id ?? uuidv7();
    if (warned) {
      await tx`
        UPDATE account_cases
        SET suspended_at = ${now}, suspended_by = ${founderId}, suspended_for = ${why},
            facts = ${facts}, facts_withheld = ${withheld}, looked_at = ${now}
        WHERE id = ${id}
      `;
    } else {
      await tx`
        INSERT INTO account_cases (id, creator_id, opened_at, suspended_at, suspended_by,
                                   suspended_for, facts, facts_withheld, looked_at)
        VALUES (${id}, ${creatorId}, ${now}, ${now}, ${founderId}, ${why}, ${facts}, ${withheld},
                ${now})
      `;
    }
    await tx`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    await placeHold(tx, { creatorId }, payoutHold(change));
    const told = await tell(tx, queue, change, `case_suspension:${id}`, notice);
    await settle(tx, [id], change);
    return {
      before: { status },
      after: { status: 'suspended', case: id, why, notice: told },
      result: id,
    };
  });
}

/**
 * Tells a suspended streamer what their review waits for, which gives it 30 more days (27.12 (b)).
 * After 180 days only a law, an authority or an open dispute can keep it open (c).
 */
export function extendReview(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: CaseChange & { caseId: string; waitsFor: ReviewWait },
): Promise<void> {
  const { creatorId, caseId, waitsFor, notice, now } = change;
  return changeAccount(sql, change, 'creator.review_wait', async (tx) => {
    const { suspension } = await holdCase(tx, creatorId, caseId);
    if (!suspension || suspension.reviewedAt || suspension.reason === 'age') {
      throw new AccountChangeError('changed');
    }
    if (reviewLimit(suspension) <= now && !mayWaitLonger(waitsFor)) {
      throw new AccountChangeError('too_late');
    }
    await tx`
      UPDATE account_cases SET waiting_for = ${waitsFor}, told_at = ${now}, looked_at = ${now}
      WHERE id = ${caseId}
    `;
    const told = await tell(tx, queue, change, `case_waiting:${caseId}:${now.getTime()}`, notice);
    await settle(tx, [caseId], change);
    return { before: null, after: { case: caseId, waitsFor, notice: told }, result: undefined };
  });
}

/**
 * Ends the review behind a suspension with the problem confirmed: the account stays suspended, and
 * its payouts go on (27.10, 27.13). For somebody who is too young it is a parent's agreement in
 * writing (3.7 (b)). `finding` is what it found, or what the parent sent. A closed account's case
 * ends with it.
 */
export function confirmSuspension(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: SettlingChange & { caseId: string; finding: string },
): Promise<void> {
  const { creatorId, caseId, finding, notice, now } = change;
  return changeAccount(sql, change, 'creator.review_end', async (tx, status) => {
    const { suspension } = await holdCase(tx, creatorId, caseId);
    if (!suspension || suspension.reviewedAt) throw new AccountChangeError('changed');
    const over = status === 'closed';
    await tx`
      UPDATE account_cases
      SET reviewed_at = ${now}, finding = ${finding}, looked_at = ${now},
          ended_at = ${over ? now : null}, outcome = ${over ? 'closed' : null}
      WHERE id = ${caseId}
    `;
    await releaseHold(tx, { creatorId }, payoutHold(change));
    const text = notice(await accountState(tx, creatorId));
    const told = await tell(tx, queue, change, `case_reviewed:${caseId}`, text);
    await settle(tx, [caseId], change);
    return {
      before: null,
      after: { case: caseId, confirmed: true, notice: told },
      result: undefined,
    };
  });
}

/**
 * Ends a suspension whose reason is gone (27.14, 3.7 (c)): the code works again and the payouts go
 * on. For an account that was closed meanwhile it is only the second, and that its owner finds it
 * open if they come back. `caseId` is the case as the founder saw it: null for an account that was
 * suspended when its owner closed it, and that they came back to.
 */
export function endSuspension(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: SettlingChange & { caseId: string | null; why: ReinstateReason },
): Promise<void> {
  const { creatorId, caseId, why, notice, now } = change;
  return changeAccount(sql, change, 'creator.reinstate', async (tx, status) => {
    const [open] = await tx<{ id: string }[]>`
      SELECT id FROM account_cases
      WHERE creator_id = ${creatorId} AND ended_at IS NULL AND suspended_at IS NOT NULL
    `;
    if ((open?.id ?? null) !== caseId) throw new AccountChangeError('changed');
    const one = caseId === null ? null : await holdCase(tx, creatorId, caseId);
    const reasons: readonly ReinstateReason[] =
      REINSTATED_FOR[one?.suspension?.reason ?? 'not_fixed'];
    if (!reasons.includes(why)) throw new AccountChangeError('changed');
    if (status === 'suspended') {
      await tx`UPDATE creators SET status = 'active' WHERE id = ${creatorId}`;
    } else if (status === 'closed' && one) {
      await tx`
        UPDATE creator_closures SET suspended = false
        WHERE creator_id = ${creatorId} AND reopened_at IS NULL
      `;
    } else {
      throw new AccountChangeError('changed');
    }
    if (one) {
      await tx`
        UPDATE account_cases SET ended_at = ${now}, outcome = 'lifted', looked_at = ${now}
        WHERE id = ${one.id}
      `;
    }
    await releaseHold(tx, { creatorId }, payoutHold(change));
    const state = await accountState(tx, creatorId);
    const key = `case_lifted:${one?.id ?? now.getTime()}`;
    const told = await tell(tx, queue, change, key, notice(state));
    if (one) await settle(tx, [one.id], change);
    return {
      before: { status },
      after: { status: state.closed ? status : 'active', case: caseId, why, notice: told },
      result: undefined,
    };
  });
}

/**
 * Announces that an account will close, 30 days ahead (30.10 (a) and (c)). For what they did not
 * fix, `caseId` is the suspension it follows, and that ends its review: their payouts go on.
 */
export function announceClosing(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: CaseChange & { why: AnnouncedClosing; caseId: string | null },
): Promise<void> {
  const { creatorId, why, caseId, notice, now } = change;
  return changeAccount(sql, change, 'creator.closing_plan', async (tx, status) => {
    if (status === 'closed') throw new AccountChangeError('closed');
    const suspended = why === 'not_fixed' && caseId ? await holdCase(tx, creatorId, caseId) : null;
    if (why === 'not_fixed' && suspended?.suspension?.reason !== 'not_fixed') {
      throw new AccountChangeError('changed');
    }
    const [closing] = await tx`
      SELECT 1 FROM account_cases
      WHERE creator_id = ${creatorId} AND ended_at IS NULL AND closing_id IS NOT NULL
    `;
    if (closing) throw new AccountChangeError('closing_already');
    const id = suspended?.id ?? uuidv7();
    const told = await tell(tx, queue, change, `case_closing:${id}:${now.getTime()}`, notice);
    if (suspended) {
      await tx`
        UPDATE account_cases
        SET closing_for = ${why}, closing_id = ${told}, looked_at = ${now},
            reviewed_at = coalesce(reviewed_at, ${now})
        WHERE id = ${id}
      `;
      await releaseHold(tx, { creatorId }, payoutHold(change));
      await settle(tx, [id], change);
    } else {
      await tx`
        INSERT INTO account_cases (id, creator_id, opened_at, closing_for, closing_id, looked_at)
        VALUES (${id}, ${creatorId}, ${now}, ${why}, ${told}, ${now})
      `;
    }
    return { before: null, after: { case: id, why, notice: told }, result: undefined };
  });
}

/** Calls an announced closing off. A suspension that it came from stands. */
export function callOffClosing(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: SettlingChange & { caseId: string },
): Promise<void> {
  const { creatorId, caseId, notice, now } = change;
  return changeAccount(sql, change, 'creator.closing_cancel', async (tx) => {
    const one = await holdCase(tx, creatorId, caseId);
    if (!one.closing) throw new AccountChangeError('changed');
    if (one.suspension) {
      await tx`
        UPDATE account_cases SET closing_for = NULL, closing_id = NULL, looked_at = ${now}
        WHERE id = ${caseId}
      `;
    } else {
      await tx`
        UPDATE account_cases SET ended_at = ${now}, outcome = 'dropped', looked_at = ${now}
        WHERE id = ${caseId}
      `;
    }
    const key = `case_closing_off:${caseId}:${now.getTime()}`;
    const text = notice(await accountState(tx, creatorId));
    const told = await tell(tx, queue, change, key, text);
    await settle(tx, [caseId], change);
    return { before: null, after: { case: caseId, notice: told }, result: undefined };
  });
}

/** Why a founder may close an account with this case now; throws when they may not. */
function closingNow(one: CreatorCase, now: Date): ClosingReason {
  const { closing, suspension } = one;
  if (closing) {
    if (caseStep(one, now).step !== 'closing_due') throw new AccountChangeError('too_early');
    return closing.reason;
  }
  const serious = suspension?.reason === 'fraud' || suspension?.reason === 'law';
  if (!serious || !suspension.reviewedAt) throw new AccountChangeError('changed');
  return 'serious_case';
}

/**
 * Closes an account: on the day that its closing was announced for, at once after a review has
 * confirmed a serious case (30.10), or, without a case, because its owner wrote to us and asked
 * (30.1). It closes as if they had pressed the button themselves (`closeAccount`), and the notice
 * goes to the address that the account had until then.
 */
export function closeByFounder(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: AccountChange & {
    caseId: string | null;
    notice: (closed: { cause: ClosingReason | 'asked'; suspended: boolean }) => NoticeText;
  },
): Promise<void> {
  const { creatorId, founderId, reason = null, caseId, notice, now } = change;
  if (!isUuid(creatorId)) return Promise.reject(new AccountChangeError('not_found'));
  return withAudit(
    sql,
    {
      actor: founderActor(founderId),
      action: 'creator.close',
      entity: `creator:${creatorId}`,
      reason,
      now,
    },
    async (tx) => {
      const [held] = (await holdStreamers(tx, [creatorId])) ?? [];
      if (!held) throw new AccountChangeError('not_found');
      if (held.status === 'closed') throw new AccountChangeError('closed');
      // Closing ends cases, so what the queue holds about any of them comes first (`holdCase`).
      const open = await tx<{ id: string }[]>`
        SELECT id FROM account_cases WHERE creator_id = ${creatorId} AND ended_at IS NULL
      `;
      await holdItems(
        tx,
        open.map(({ id }) => id),
      );
      const cause =
        caseId === null ? 'asked' : closingNow(await holdCase(tx, creatorId, caseId), now);
      await closeForStreamer(tx, held, { cause, now });
      const told = await tell(
        tx,
        queue,
        change,
        `closed:${now.getTime()}`,
        notice({ cause, suspended: held.status === 'suspended' }),
        held.email,
      );
      const ended = await tx<{ id: string }[]>`
        SELECT id FROM account_cases WHERE creator_id = ${creatorId} AND ended_at IS NOT NULL
      `;
      await settle(
        tx,
        ended.map(({ id }) => id),
        change,
      );
      return {
        before: { status: held.status },
        after: { status: 'closed', case: caseId, cause, notice: told },
        result: undefined,
      };
    },
  );
}

/**
 * Lets the owner of an account that we closed come back to it (30.7): they sign in with the Twitch
 * or Google account they had, and agree to the terms again. Not while the review behind its
 * suspension is still open.
 */
export function letCreatorReturn(sql: postgres.Sql, change: AccountChange): Promise<void> {
  const { creatorId, now } = change;
  return changeAccount(sql, change, 'creator.may_return', async (tx, status) => {
    if (status !== 'closed') throw new AccountChangeError('changed');
    const [review] = await tx`
      SELECT 1 FROM account_cases WHERE creator_id = ${creatorId} AND ended_at IS NULL
    `;
    if (review) throw new AccountChangeError('under_review');
    const let_ = await tx`
      UPDATE creator_closures SET may_return_at = ${now}, suspended = false
      WHERE creator_id = ${creatorId} AND reopened_at IS NULL AND may_return_at IS NULL
        AND cause NOT IN ('unfinished', 'asked')
    `;
    if (let_.count !== 1) throw new AccountChangeError('no_change');
    return { before: null, after: { mayReturn: true }, result: undefined };
  });
}

/**
 * Opens an item in the founders' queue for every case that waits for one of them (27.3, 27.12): the
 * worker runs it every morning, and a second run opens nothing twice. A case that a founder is
 * changing at this moment is dealt with, and so is one whose item is open or being decided: this
 * waits for nobody. Says how many were opened.
 */
export async function openCaseItems(sql: postgres.Sql, now: Date): Promise<number> {
  return sql.begin(async (tx) => {
    const held = await tx<{ id: string }[]>`
      SELECT id FROM account_cases WHERE ended_at IS NULL ORDER BY id FOR UPDATE SKIP LOCKED
    `;
    const open = await readCases(tx, tx`k.id = ANY (${held.map(({ id }) => id)}::uuid[])`);
    const pages = await tx<{ id: string; handle: string }[]>`
      SELECT id, handle FROM creators WHERE id = ANY (${open.map((one) => one.creatorId)}::uuid[])
    `;
    const waiting = await tx<{ subject: string }[]>`
      SELECT subject FROM founder_queue_items WHERE kind = 'account_case' AND status = 'open'
    `;
    const asked = new Set(waiting.map(({ subject }) => subject));
    let opened = 0;
    for (const one of open) {
      const look = caseLook(one, now);
      if (!look || asked.has(caseSubjects(one.id)[look])) continue;
      const { step } = caseStep(one, now);
      if (step === 'fix' || step === 'too_young' || step === 'ended') continue;
      const page = pages.find(({ id }) => id === one.creatorId)?.handle ?? '';
      const item = await openQueueItem(tx, {
        kind: 'account_case',
        subject: caseSubjects(one.id)[look],
        evidence: { page: `@${page}`, waits: look === 'deadline' ? look : step },
        now,
      });
      if (item.opened) opened += 1;
    }
    return opened;
  });
}
