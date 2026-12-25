import {
  isUuid,
  licenceEndsOn,
  licenceMayEnd,
  mayPauseLicence,
  uuidv7,
  withReference,
  type Keyring,
  type LicenceBreach,
  type LicenceOutcome,
} from '@sp/domain';
import type postgres from 'postgres';

import { founderActor } from './account-change';
import { withAudit } from './audit';
import { DecisionRefused } from './decision-refused';
import { openQueueItem, settleQueueItems } from './founder-queue';
import { mayGiveBack, readLicences, type LicenceCase, type PersonLicence } from './licence-record';
import type { TransactionalQueue } from './messages';
import { followOrder } from './order-state';
import {
  beginThread,
  countSupportMessages,
  lockAccount,
  lockSupportThread,
  type SupportThread,
} from './support';
import { sayInThread, whyNoAnswer } from './support-answers';

/**
 * What founders do about the licence of a copy (Game Licence 14; Buyer Terms 18.4 to 18.8): tell its
 * owner that it will end and why, pause it where waiting would do serious harm, keep it or end it once their
 * days are over, end it because they give it up, and give it back. Its owner is told in the same
 * transaction, in a conversation of the support inbox, where their answer comes in too. Nothing here
 * happens by itself: a job only brings the cases whose days are over into the founders' queue.
 *
 * Locks, in the order of `support.ts`: the owner's account, the open queue items, the conversation,
 * the order, the copy, the case. Two founders, or a founder and somebody who writes to us, so
 * follow one another, and the second finds what the first left.
 */

/** What an email about a licence says, before it has a name in its subject and a founder's under it. */
export interface LicenceLetter {
  subject: string;
  body: string;
}

/** What a founder's change comes with. */
export interface LicenceChange {
  /** `entitlements.id`. */
  licenceId: string;
  founderId: string;
  /** Why, in the founder's own words: for the log alone. */
  reason: string;
  /** The founder's first name, which stands under the email. */
  signature: string;
  queue: TransactionalQueue;
  sealing: Keyring;
  requestId: string;
  now: Date;
}

export type LicenceProblem =
  /** There is no such copy, or its owner has deleted their account. */
  | 'not_found'
  /** Somebody has done something about it since the founder looked, or it has gone another way. */
  | 'changed'
  /** This breach may not be paused at once (14.4). */
  | 'may_not_pause'
  /** The days that our email gave them are not over (14.2). */
  | 'too_early'
  /** Our email that it will end did not reach them. */
  | 'not_told'
  /** They have written to us, so they get our reasons (14.3). */
  | 'reasons_needed'
  /** They have written to us in another conversation since, and nobody has answered. */
  | 'waits_elsewhere'
  /** They have written since the founder looked. */
  | 'more_to_read';

/** A change that cannot be made; nothing was. */
export class LicenceError extends Error {
  constructor(readonly code: LicenceProblem) {
    super(`the licence cannot be changed: ${code}`);
    this.name = 'LicenceError';
  }
}

const itemSubjects = (threadId: string, caseId: string | null) => [
  `support_thread:${threadId}`,
  ...(caseId ? [`licence_case:${caseId}`] : []),
];

interface Held {
  licence: PersonLicence;
  userId: string;
  /** The case that is open. */
  open: LicenceCase | null;
  /** Our conversation about it: of the open case, or else the newest. */
  thread: SupportThread | null;
}

/** Holds a copy, with everything that a change of it goes through, and reads how it stands. */
async function holdLicence(tx: postgres.TransactionSql, licenceId: string): Promise<Held> {
  if (!isUuid(licenceId)) throw new LicenceError('not_found');
  const [copy] = await tx<{ userId: string; orderId: string | null }[]>`
    SELECT user_id AS "userId", order_id AS "orderId" FROM entitlements WHERE id = ${licenceId}
  `;
  // From here on nobody else changes it: whoever does begins with the account.
  if (!copy || !(await lockAccount(tx, copy.userId))) throw new LicenceError('not_found');
  const before = await readOne(tx, licenceId);
  const openCase = before.case && !before.case.ended ? before.case : null;
  if (before.thread) {
    await tx`
      SELECT FROM founder_queue_items
      WHERE status = 'open' AND subject = ANY (${itemSubjects(before.thread.id, openCase?.id ?? null)})
      ORDER BY id FOR UPDATE
    `;
  }
  const thread = before.thread ? await lockSupportThread(tx, before.thread.id) : null;
  if (copy.orderId) {
    await tx`SELECT FROM orders WHERE id = ${copy.orderId} FOR NO KEY UPDATE`;
  }
  await tx`SELECT FROM entitlements WHERE id = ${licenceId} FOR NO KEY UPDATE`;
  if (openCase) await tx`SELECT FROM licence_cases WHERE id = ${openCase.id} FOR UPDATE`;
  const licence = await readOne(tx, licenceId);
  const open = licence.case && !licence.case.ended ? licence.case : null;
  return { licence, userId: copy.userId, open, thread };
}

async function readOne(tx: postgres.TransactionSql, licenceId: string): Promise<PersonLicence> {
  const [licence] = await readLicences(tx, tx`e.id = ${licenceId}`);
  if (!licence) throw new LicenceError('not_found');
  return licence;
}

/** The open case that a founder saw; anything else has changed since. */
function theCase(held: Held, caseId: string): { open: LicenceCase; thread: SupportThread } {
  const { open, thread, licence } = held;
  if (open?.id !== caseId || !thread || licence.status === 'revoked') {
    throw new LicenceError('changed');
  }
  return { open, thread };
}

/** Refuses what was decided without everything that they have written; `read` is what the page had. */
async function readAll(
  tx: postgres.TransactionSql,
  thread: SupportThread | null,
  read: number,
): Promise<void> {
  if (thread && (await countSupportMessages(tx, thread.id)) !== read) {
    throw new LicenceError('more_to_read');
  }
}

/** Makes a founder's change of a copy, held, and written into the audit log. */
function changeLicence(
  sql: postgres.Sql,
  { licenceId, founderId, reason, now }: LicenceChange,
  action: string,
  change: (
    tx: postgres.TransactionSql,
    held: Held,
  ) => Promise<{ before: Record<string, unknown>; after: Record<string, unknown> }>,
): Promise<void> {
  return withAudit(
    sql,
    {
      actor: founderActor(founderId),
      action: `licence.${action}`,
      entity: `entitlement:${licenceId}`,
      reason,
      now,
    },
    async (tx) => ({ ...(await change(tx, await holdLicence(tx, licenceId))), result: undefined }),
  );
}

/** A conversation about this copy, with nothing in it yet. */
const newThread = (tx: postgres.TransactionSql, { licence, userId }: Held, now: Date) =>
  beginThread(tx, {
    ...{ userId, topic: 'licence', began: 'founder', now },
    game: { orderId: licence.order?.id ?? null, entitlementId: licence.id },
  });

/**
 * Tells its owner what was decided, in their conversation. What they had written before it is answered
 * by that, so what the queue held about it is done. Returns the message, which the audit row
 * names: without that row no email about it goes out (migration 0202).
 *
 * Nobody keeps a founder from deciding by stopping our mail, or by an address that does not work: what
 * we wrote then stays in the conversation, and the job gives the email up. It has not told them, so
 * a licence that was not announced before cannot end by it (`undelivered`).
 */
async function tell(
  tx: postgres.TransactionSql,
  thread: SupportThread,
  change: LicenceChange,
  letter: LicenceLetter,
  caseId: string | null,
): Promise<string> {
  const { founderId, signature, now } = change;
  const { said } = await sayInThread(
    tx,
    thread,
    {
      ...{ signature, text: letter.body, subject: withReference(letter.subject, thread.reference) },
      ...{ queue: change.queue, sealing: change.sealing, requestId: change.requestId },
    },
    { founderId, itemId: null, now },
  );
  const settled = { founderId, now, subjects: itemSubjects(thread.id, caseId) };
  await settleQueueItems(tx, { ...settled, kind: 'support', decision: 'settled' });
  await settleQueueItems(tx, { ...settled, kind: 'licence_case', decision: 'looked' });
  return said;
}

const setLicence = (
  tx: postgres.TransactionSql,
  licenceId: string,
  to: { status: 'active' | 'suspended' | 'revoked'; stopped: 'paused' | 'ended' | null },
  now: Date,
) => tx`
  UPDATE entitlements
  SET status = ${to.status}, stopped = ${to.stopped},
      revoked_at = CASE WHEN ${to.status === 'revoked'}
                        THEN coalesce(revoked_at, GREATEST(${now}, created_at)) END
  WHERE id = ${licenceId}
`;

/** Takes a founder's stop off a copy: its order says what its owner has, or else they have it. */
async function giveBack(
  tx: postgres.TransactionSql,
  licence: PersonLicence,
  now: Date,
): Promise<void> {
  if (!licence.order) {
    await setLicence(tx, licence.id, { status: 'active', stopped: null }, now);
    return;
  }
  await tx`UPDATE entitlements SET stopped = NULL WHERE id = ${licence.id}`;
  await followOrder(tx, licence.order.id, now);
}

const endCase = (
  tx: postgres.TransactionSql,
  caseId: string,
  outcome: LicenceOutcome,
  now: Date,
) => tx`
  UPDATE licence_cases SET ended_at = ${now}, outcome = ${outcome}, looked_at = ${now}
  WHERE id = ${caseId}
`;

const PAUSED = { status: 'suspended', stopped: 'paused' } as const;
const ENDED = { status: 'revoked', stopped: 'ended' } as const;
const was = ({ status, stopped }: PersonLicence) => ({ status, stopped });

/**
 * Tells somebody that their licence will end (14.2), and pauses the copy at once if `pause` says so
 * and the breach allows it (14.4). `letter` is written for the day that the email names.
 */
export function planLicenceEnd(
  sql: postgres.Sql,
  change: LicenceChange & {
    breach: LicenceBreach;
    pause: boolean;
    letter: (told: { endsOn: Date; bought: boolean; game: string }) => LicenceLetter;
  },
): Promise<void> {
  const { breach, pause, now } = change;
  return changeLicence(sql, change, 'plan_end', async (tx, held) => {
    const { licence, open } = held;
    if (open || licence.status === 'revoked') throw new LicenceError('changed');
    if (pause && !mayPauseLicence(breach)) throw new LicenceError('may_not_pause');
    const thread = await newThread(tx, held, now);
    // Their days begin with an email that reaches them (14.2). A pause waits for nothing (14.4).
    const why = pause ? null : await whyNoAnswer(tx, thread, now);
    if (why) {
      throw new DecisionRefused(
        `${why} A licence ends only after an email that reached them.${mayPauseLicence(breach) ? ' If waiting would do serious harm, you can still pause the copy at once.' : ''}`,
      );
    }
    const endsOn = licenceEndsOn(now);
    const letter = change.letter({
      ...{ endsOn, game: licence.game, bought: licence.order !== null },
    });
    const message = await tell(tx, thread, change, letter, null);
    const caseId = uuidv7();
    await tx`
      INSERT INTO licence_cases (id, entitlement_id, thread_id, breach, opened_at, opened_by, ends_on,
                                 paused_at, looked_at)
      VALUES (${caseId}, ${licence.id}, ${thread.id}, ${breach}, ${now}, ${change.founderId},
              ${endsOn}, ${pause ? now : null}, ${now})
    `;
    if (pause) await setLicence(tx, licence.id, PAUSED, now);
    return {
      before: was(licence),
      after: { ...(pause ? PAUSED : was(licence)), case: caseId, breach, message },
    };
  });
}

/** Pauses the copy of an open case, since waiting would do serious harm after all (14.4). */
export function pauseLicence(
  sql: postgres.Sql,
  change: LicenceChange & {
    caseId: string;
    letter: (told: { game: string; toldAt: Date }) => LicenceLetter;
  },
): Promise<void> {
  const { caseId, now } = change;
  return changeLicence(sql, change, 'pause', async (tx, held) => {
    const { open, thread } = theCase(held, caseId);
    const { licence } = held;
    if (!mayPauseLicence(open.breach)) throw new LicenceError('may_not_pause');
    if (open.pausedAt) throw new LicenceError('changed');
    const letter = change.letter({ game: licence.game, toldAt: open.openedAt });
    const message = await tell(tx, thread, change, letter, caseId);
    await tx`
      UPDATE licence_cases SET paused_at = ${now}, looked_at = ${now} WHERE id = ${caseId}
    `;
    await setLicence(tx, licence.id, PAUSED, now);
    return { before: was(licence), after: { ...PAUSED, case: caseId, message } };
  });
}

/** Whether the payment of a copy is in dispute, which keeps it on hold whatever we decide. */
const disputed = ({ order }: PersonLicence) => order?.status === 'disputed';

/** Ends a case without ending the licence: they put it right, or we were wrong (14.3, 18.7). */
export function keepLicence(
  sql: postgres.Sql,
  change: LicenceChange & {
    caseId: string;
    why: 'fixed' | 'wrong';
    /** How many messages the conversation had as the founder read it. */
    read: number;
    letter: (told: { game: string; paused: boolean; disputed: boolean }) => LicenceLetter;
  },
): Promise<void> {
  const { caseId, why, now } = change;
  return changeLicence(sql, change, 'keep', async (tx, held) => {
    const { open, thread } = theCase(held, caseId);
    const { licence } = held;
    await readAll(tx, thread, change.read);
    const paused = open.pausedAt !== null;
    const letter = change.letter({ game: licence.game, paused, disputed: disputed(licence) });
    const message = await tell(tx, thread, change, letter, caseId);
    await endCase(tx, caseId, 'kept', now);
    if (paused) await giveBack(tx, licence, now);
    const now_ = await readOne(tx, licence.id);
    return { before: was(licence), after: { ...was(now_), case: caseId, why, message } };
  });
}

/** Ends the licence of an open case, once the days are over that our email gave them (14.2). */
export function endLicence(
  sql: postgres.Sql,
  change: LicenceChange & {
    caseId: string;
    read: number;
    /** Our reasons go into the letter. */
    reasons: boolean;
    letter: (told: {
      game: string;
      breach: LicenceBreach;
      toldAt: Date;
      bought: boolean;
    }) => LicenceLetter;
  },
): Promise<void> {
  const { caseId, now } = change;
  return changeLicence(sql, change, 'end', async (tx, held) => {
    const { open, thread } = theCase(held, caseId);
    const { licence } = held;
    if (licenceMayEnd(open.endsOn) > now) throw new LicenceError('too_early');
    await readAll(tx, thread, change.read);
    const { undelivered, elsewhere } = open;
    if (elsewhere.waitingSince) throw new LicenceError('waits_elsewhere');
    const answered = (licence.thread?.theirs ?? 0) > 0;
    // One who answered our email has read it, whatever became of the address since.
    if (undelivered && !answered) throw new LicenceError('not_told');
    if ((answered || elsewhere.messages > 0) && !change.reasons) {
      throw new LicenceError('reasons_needed');
    }
    const letter = change.letter({
      ...{ game: licence.game, breach: open.breach, toldAt: open.openedAt },
      bought: licence.order !== null,
    });
    const message = await tell(tx, thread, change, letter, caseId);
    await endCase(tx, caseId, 'ended', now);
    await setLicence(tx, licence.id, ENDED, now);
    return { before: was(licence), after: { ...ENDED, case: caseId, message } };
  });
}

/** Ends a licence for good because its owner has asked us to (14.6). An open case about it ends too. */
export function giveUpLicence(
  sql: postgres.Sql,
  change: LicenceChange & {
    letter: (told: { game: string; bought: boolean }) => LicenceLetter;
  },
): Promise<void> {
  const { now } = change;
  return changeLicence(sql, change, 'give_up', async (tx, held) => {
    const { licence, open, thread } = held;
    if (licence.status === 'revoked') throw new LicenceError('changed');
    const letter = change.letter({ game: licence.game, bought: licence.order !== null });
    const conversation = open && thread ? thread : await newThread(tx, held, now);
    const message = await tell(tx, conversation, change, letter, open?.id ?? null);
    if (open) await endCase(tx, open.id, 'given_up', now);
    await setLicence(tx, licence.id, ENDED, now);
    return {
      before: was(licence),
      after: { ...ENDED, ...(open ? { case: open.id } : {}), message },
    };
  });
}

/** Gives back a licence that ended by a founder's hand: we were wrong, or they ask for it (18.7). */
export function giveLicenceBack(
  sql: postgres.Sql,
  change: LicenceChange & {
    /** We were wrong, or they gave it up and ask for it back. */
    why: 'wrong' | 'asked';
    read: number;
    letter: (told: { game: string; disputed: boolean }) => LicenceLetter;
  },
): Promise<void> {
  const { now } = change;
  return changeLicence(sql, change, 'give_back', async (tx, held) => {
    const { licence, thread } = held;
    if (!mayGiveBack(licence)) throw new LicenceError('changed');
    await readAll(tx, thread, change.read);
    const letter = change.letter({ game: licence.game, disputed: disputed(licence) });
    const conversation = thread ?? (await newThread(tx, held, now));
    const message = await tell(tx, conversation, change, letter, null);
    await giveBack(tx, licence, now);
    const back = await readOne(tx, licence.id);
    if (back.status === 'revoked') throw new LicenceError('changed');
    return { before: was(licence), after: { ...was(back), why: change.why, message } };
  });
}

/** Days after which an open case comes up again. */
const LOOK_AGAIN_DAYS = 7;

/**
 * Brings the open cases that wait for a founder into their queue: once the days are over that our email
 * gave them, and every week after that (Game Licence 14.2, 14.3). What somebody answers comes in as an
 * item of the support inbox. A copy that is gone for another reason, a refund or a closed
 * account, ends its case. The worker runs this every morning; a second run opens nothing twice, and
 * whatever a founder is changing at this moment is left alone. Says how many were opened.
 */
export async function openLicenceItems(sql: postgres.Sql, now: Date): Promise<number> {
  return sql.begin(async (tx) => {
    const cases = await tx<
      {
        id: string;
        licenceId: string;
        breach: LicenceBreach;
        endsOn: Date;
        lookedAt: Date;
        game: string;
        gone: boolean;
      }[]
    >`
      SELECT k.id, e.id AS "licenceId", k.breach, k.ends_on AS "endsOn", k.looked_at AS "lookedAt",
             g.title AS game, e.status = 'revoked' AS gone
      FROM licence_cases k JOIN entitlements e ON e.id = k.entitlement_id
      JOIN games g ON g.id = e.game_id
      WHERE k.ended_at IS NULL ORDER BY e.id FOR UPDATE OF e, k SKIP LOCKED
    `;
    // One whose item is open, or being decided at this moment, waits for nobody here.
    const waiting = await tx<{ subject: string }[]>`
      SELECT subject FROM founder_queue_items WHERE kind = 'licence_case' AND status = 'open'
    `;
    const asked = new Set(waiting.map(({ subject }) => subject));
    let opened = 0;
    for (const { id, licenceId, breach, endsOn, lookedAt, game, gone } of cases) {
      const subject = `licence_case:${id}`;
      if (gone) {
        await endCase(tx, id, 'gone', now);
        // If its money comes back to us after all, they have it as before.
        await tx`UPDATE entitlements SET stopped = NULL WHERE id = ${licenceId}`;
        continue;
      }
      const due = licenceMayEnd(endsOn);
      const again = new Date(lookedAt.getTime() + LOOK_AGAIN_DAYS * 24 * 60 * 60 * 1000);
      if (asked.has(subject) || due > now || (lookedAt >= due && again > now)) continue;
      const evidence = { game, breach };
      const item = await openQueueItem(tx, { kind: 'licence_case', subject, evidence, now });
      if (item.opened) opened += 1;
    }
    return opened;
  });
}
