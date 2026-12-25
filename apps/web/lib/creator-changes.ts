import {
  AccountChangeError,
  addCreatorNote,
  announceClosing,
  callOffClosing,
  changeSignIn,
  clearFlags,
  closeByFounder,
  closeSecondAccount,
  confirmSuspension,
  CorrectionRefused,
  correctReferral,
  creatorByHandle,
  creatorCases,
  creditSales,
  deleteCreatorNote,
  endSuspension,
  endWarning,
  extendReview,
  holdPayouts,
  holdSales,
  letCreatorReturn,
  moveCode,
  pauseForCreator,
  releaseSales,
  SALES_AT_ONCE,
  signOutCreator,
  stopWatchingYouTube,
  suspendCreator,
  takeSalesBack,
  voidReferral,
  warnCreator,
  type AccountChange,
  type CreatorCase,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  ANNOUNCED_CLOSINGS,
  isEmailSyntaxOk,
  letterText,
  REINSTATED_FOR,
  REQUEST_ID_HEADER,
  REVIEW_WAITS,
  SUSPENSION_REASONS,
} from '@sp/domain';
import type { OnePerson } from '@sp/emails';
import type postgres from 'postgres';
import { z } from 'zod';

import { ACCOUNT_PROBLEMS, SHOWS_ONE_PERSON } from '../chrome/creator-copy';
import { WORDS_MAX } from '../chrome/notice-words';
import { TAKEN_FOR } from '../chrome/sale-copy';
import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { accountNotices, type AccountNotices } from './creator-notices';
import { errorResponse } from './http';
import { webMessageQueue } from './message-queue';
import { reportedHandle } from './reported-handle';

/**
 * What a founder changes about a creator's account (plan 12.1, 14.2; Creator Terms 3.7, 4.8, 4.10,
 * 6.7, 27, 28, 30 and 36), each a POST to `/console/api/creators/<id>/<name>`. The rules, the audit
 * row and the creator's row that each one holds are in `@sp/db`; here is what each takes, and what
 * the creator reads. Nothing that a founder typed goes into a log line.
 */

/** What a change works with: the request it came with, who makes it, and how it writes to them. */
interface Making {
  request: Request;
  sql: postgres.Sql;
  by: AccountChange;
  queue: () => Promise<TransactionalQueue>;
  notices: AccountNotices;
}

/** Makes a change once the body is right. Answers with a refusal, or nothing. */
type Change = (making: Making) => Promise<Response | undefined>;

const change =
  <T>(schema: z.ZodType<T>, make: (making: Making, input: T) => Promise<unknown>): Change =>
  async (making) => {
    const body = await parse(making.request, schema);
    if (!body.ok) return body.response;
    const refused = await make(making, body.value);
    return refused instanceof Response ? refused : undefined;
  };

/** What a founder writes to a creator, or about one: their own lines, and nothing unseen in them. */
const words = z
  .string()
  .max(2 * WORDS_MAX)
  .transform(letterText)
  .pipe(z.string().min(1).max(WORDS_MAX));
/** Why, for the audit log: one line. */
const reason = plainText(500);
const caseId = z.uuid();
const because = z.strictObject({ reason });
/** Sales with one of their codes, and why. */
const someSales = z.strictObject({
  orderIds: z.array(z.uuid()).min(1).max(SALES_AT_ONCE),
  reason,
});

const REINSTATE_REASONS = [...new Set(Object.values(REINSTATED_FOR).flat())];
const ONE_PERSON = Object.keys(SHOWS_ONE_PERSON) as OnePerson[];

/** The open case that a step is about, for the words of its notice; `@sp/db` holds it and looks again. */
async function openCase({ sql, by }: Making, id: string): Promise<CreatorCase> {
  const one = (await creatorCases(sql, by.creatorId)).find((found) => found.id === id);
  if (!one || one.ended) throw new AccountChangeError('changed');
  return one;
}

/** Another creator, named by the address of their page or the name at its end. */
const page = z.string().max(200);
const byPage = async ({ sql }: Making, typed: string): Promise<string | null> => {
  const handle = reportedHandle(typed);
  return handle && creatorByHandle(sql, handle);
};
const noPage = ({ request }: Making) =>
  errorResponse(request, 404, 'no_page', 'No creator has this page.');

async function suspendedCase(making: Making, id: string) {
  const { suspension } = await openCase(making, id);
  if (!suspension) throw new AccountChangeError('changed');
  return suspension;
}

const CHANGES = {
  /** Asks them to fix something: they have 14 days (27.5). */
  warn: change(
    z.strictObject({ problem: words }),
    async ({ sql, queue, by, notices }, { problem }) =>
      warnCreator(sql, await queue(), { ...by, problem, notice: notices.warned(problem) }),
  ),
  /** They fixed it, or we take it back. */
  'settle-warning': change(
    z.strictObject({ caseId, outcome: z.enum(['fixed', 'dropped']) }),
    async ({ sql, queue, by, notices }, input) =>
      endWarning(sql, await queue(), { ...by, ...input, notice: notices.settled(input.outcome) }),
  ),
  /** Suspends the account, from a warning or by itself (27.6, 3.7). */
  suspend: change(
    z.strictObject({
      caseId: caseId.nullable(),
      why: z.enum(SUSPENSION_REASONS),
      facts: words,
      /** They read that there are details we keep back, and not these (27.8). */
      withheld: z.boolean(),
    }),
    async ({ sql, queue, by, notices }, input) =>
      suspendCreator(sql, await queue(), {
        ...by,
        ...input,
        notice: notices.suspended(input.why, input.withheld ? null : input.facts),
      }),
  ),
  /** Says whom a review waits for (27.12 (b)). */
  'extend-review': change(
    z.strictObject({ caseId, waitsFor: z.enum(REVIEW_WAITS), details: words }),
    async (making, { details, ...input }) => {
      const { sql, queue, by, notices } = making;
      const suspension = await suspendedCase(making, input.caseId);
      return extendReview(sql, await queue(), {
        ...by,
        ...input,
        notice: notices.waits(suspension, input.waitsFor, details),
      });
    },
  ),
  /** Finishes a review that confirmed the problem, or notes that a parent agreed (27.10, 3.7 (b)). */
  'finish-review': change(
    z.strictObject({ caseId, finding: words, withheld: z.boolean() }),
    async (making, { withheld, ...input }) => {
      const { sql, queue, by, notices } = making;
      const suspension = await suspendedCase(making, input.caseId);
      return confirmSuspension(sql, await queue(), {
        ...by,
        ...input,
        notice: (state) =>
          notices.reviewed(suspension.reason, withheld ? null : input.finding, state),
      });
    },
  ),
  /** Ends a suspension whose reason is gone (27.14, 3.7 (c)). */
  reinstate: change(
    z.strictObject({ caseId: caseId.nullable(), why: z.enum(REINSTATE_REASONS) }),
    async ({ sql, queue, by, notices }, input) =>
      endSuspension(sql, await queue(), {
        ...by,
        ...input,
        notice: (state) => notices.reinstated(input.why, state),
      }),
  ),
  /** Announces a closing 30 days ahead (30.10 (a) and (c)). */
  'announce-closing': change(
    z.strictObject({
      caseId: caseId.nullable(),
      why: z.enum(ANNOUNCED_CLOSINGS),
      facts: words.nullable(),
    }),
    async ({ sql, queue, by, notices }, { facts, ...input }) =>
      announceClosing(sql, await queue(), {
        ...by,
        ...input,
        notice: notices.closes(input.why, facts),
      }),
  ),
  /** Calls an announced closing off. */
  'call-off-closing': change(z.strictObject({ caseId }), async (making, input) => {
    const { sql, queue, by, notices } = making;
    const { closing } = await openCase(making, input.caseId);
    if (!closing) throw new AccountChangeError('changed');
    return callOffClosing(sql, await queue(), {
      ...by,
      ...input,
      notice: (state) => notices.staysOpen(closing.reason, state),
    });
  }),
  /** Closes the account as its case says, on the day that was announced or at once (30.10). */
  close: change(
    z.strictObject({ caseId, facts: words.nullable() }),
    async ({ sql, queue, by, notices }, { facts, ...input }) =>
      closeByFounder(sql, await queue(), {
        ...by,
        ...input,
        notice: (closed) => notices.closed(closed, facts),
      }),
  ),
  /** Closes the account because its owner wrote to us and asked (30.1). */
  'close-as-asked': change(because, async ({ sql, queue, by, notices }, why) =>
    closeByFounder(sql, await queue(), {
      ...by,
      ...why,
      caseId: null,
      notice: (closed) => notices.closed(closed, null),
    }),
  ),
  /** Lets the owner of an account that we closed come back (30.7). */
  'let-return': change(because, ({ sql, by }, why) => letCreatorReturn(sql, { ...by, ...why })),
  /** Pauses tips, recaps and playtest invitations for somebody who asked us (T32). */
  'pause-emails': change(because, ({ sql, by }, why) =>
    pauseForCreator(sql, { ...by, ...why, paused: true }),
  ),
  'resume-emails': change(because, ({ sql, by }, why) =>
    pauseForCreator(sql, { ...by, ...why, paused: false }),
  ),
  /** Holds their payouts while it is not clear whose their bank details are (16.10). */
  'hold-payouts': change(because, ({ sql, by }, why) => holdPayouts(sql, { ...by, ...why })),
  /** Stops watching a YouTube channel for somebody who wrote to us (25.5). */
  'stop-watching': change(
    z.strictObject({ channelId: z.string().min(1).max(64), reason }),
    ({ sql, by }, input) => stopWatchingYouTube(sql, { ...by, ...input }),
  ),
  /** Ends every session, on every device. */
  'sign-out': change(because, ({ sql, by }, why) => signOutCreator(sql, { ...by, ...why })),
  /** Another address, or no more sign-in with the platform accounts they had (4.8). */
  'change-sign-in': change(
    z.strictObject({ email: z.string().max(320).nullable(), forget: z.boolean(), reason }),
    async ({ request, sql, queue, by, notices }, input) => {
      const email = input.email?.trim() || null;
      if (email !== null && !isEmailSyntaxOk(email)) {
        const wrong = 'Check the address. It should look like name@example.com.';
        return errorResponse(request, 422, 'bad_email', wrong);
      }
      return changeSignIn(sql, await queue(), { ...by, ...input, email, notice: notices.signIn });
    },
  ),
  /** Closes somebody's second account, named by its page, so that they go on with this one (4.10). */
  'close-second': change(z.strictObject({ page, reason }), async (making, input) => {
    const { sql, queue, by, notices } = making;
    const secondId = await byPage(making, input.page);
    if (!secondId) return noPage(making);
    return closeSecondAccount(sql, await queue(), {
      ...{ ...by, reason: input.reason, secondId },
      notices: notices.oneAccount,
    });
  }),
  /** Puts right who invited them; `from` is whom the founder saw there (T48, 36.10). */
  'correct-referral': change(
    z.strictObject({ from: z.uuid().nullable(), page, reason }),
    async (making, { page: typed, ...input }) => {
      const { sql, queue, by, notices } = making;
      const to = await byPage(making, typed);
      if (!to) return noPage(making);
      const reading = { to, notices: notices.referral };
      return correctReferral(sql, await queue(), { ...by, ...input, ...reading });
    },
  ),
  /** Records that they and whoever invited them are one person, for good (P33, 36.24). */
  'void-referral': change(
    z.strictObject({ from: z.uuid(), shows: z.enum(ONE_PERSON), reason }),
    async ({ sql, queue, by, notices }, { shows, ...input }) =>
      voidReferral(sql, await queue(), { ...by, ...input, notice: notices.onePerson(shows) }),
  ),
  /** Hands a code of theirs to the creator whose channel has that name (P13, 6.7, 6.8). */
  'move-code': change(
    z.strictObject({ code: z.string().min(1).max(20), page, reason }),
    async (making, { page: typed, ...input }) => {
      const { sql, queue, by, notices } = making;
      const to = await byPage(making, typed);
      if (!to) return noPage(making);
      return moveCode(sql, await queue(), {
        ...{ ...by, ...input, to },
        notices: {
          moved: (left) => notices.codeMoved(input.code, left),
          received: notices.codeReceived(input.code),
        },
      });
    },
  ),
  /** Takes back a sign of fraud that a founder had confirmed (28.4). */
  'clear-flags': change(because, async ({ sql, queue, by, notices }, why) =>
    clearFlags(sql, await queue(), { ...by, ...why, notice: notices.flagsCleared }),
  ),
  /** Credits orders that we had wrongly taken for their own purchase, or for fraud (8.4, 28.4). */
  'credit-sales': change(someSales, async ({ sql, queue, by, notices }, input) =>
    creditSales(sql, await queue(), { ...by, ...input, notice: notices.salesCredited }),
  ),
  /** Takes the commission back on sales that were none (8.3, 8.6). */
  'take-sales-back': change(
    someSales.extend({ why: z.enum(TAKEN_FOR.map(({ value }) => value)) }),
    async ({ sql, queue, by, notices }, input) =>
      takeSalesBack(sql, await queue(), {
        ...{ ...by, ...input },
        notice: notices.salesTakenBack(input.why),
      }),
  ),
  /** Holds what sales pay while a founder looks into them, and lets them go (27.2, 27.4). */
  'hold-sales': change(someSales, ({ sql, by }, input) => holdSales(sql, { ...by, ...input })),
  'release-sales': change(someSales, ({ sql, by }, input) =>
    releaseSales(sql, { ...by, ...input }),
  ),
  /** Writes something down about them, for the founders alone. */
  'add-note': change(z.strictObject({ body: words }), ({ sql, by }, input) =>
    addCreatorNote(sql, { ...by, ...input }),
  ),
  'delete-note': change(z.strictObject({ noteId: z.uuid() }), ({ sql, by }, input) =>
    deleteCreatorNote(sql, { ...by, ...input }),
  ),
} satisfies Record<string, Change>;

/** The last part of a change's address. */
export type CreatorChange = keyof typeof CHANGES;

export interface CreatorChangeDeps extends ConsoleDeps {
  /** Takes the email that tells the creator. */
  queue: () => Promise<TransactionalQueue>;
}

/** POST `/console/api/creators/<id>/<name>`: makes the change, or says why it cannot be made. */
export function creatorChangeRoute(
  getDeps: () => CreatorChangeDeps = () => ({ ...webConsoleDeps(), queue: webMessageQueue }),
) {
  return (request: Request, creatorId: string, name: string): Promise<Response> =>
    withConsole<object>(async (_request, _context, { founder }) => {
      const { sql, origin, queue, clock = () => new Date() } = getDeps();
      if (!Object.hasOwn(CHANGES, name)) {
        return errorResponse(request, 404, 'not_found', 'There is no such change.');
      }
      const now = clock();
      const requestId = acceptRequestId(request.headers.get(REQUEST_ID_HEADER));
      try {
        const refused = await CHANGES[name as CreatorChange]({
          ...{ request, sql, queue },
          by: { creatorId, founderId: founder.userId, requestId, now },
          notices: accountNotices({ origin, now }),
        });
        return refused ?? Response.json({}, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        // The plan does not allow it, for the reason that the database gave.
        if (error instanceof CorrectionRefused) {
          return errorResponse(request, 409, 'refused', error.message);
        }
        if (!(error instanceof AccountChangeError)) throw error;
        const { status, message } = ACCOUNT_PROBLEMS[error.code];
        return errorResponse(request, status, error.code, message);
      }
    }, getDeps)(request, {});
}
