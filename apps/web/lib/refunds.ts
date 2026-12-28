import { REFUND_REVIEW_DAYS } from '@sp/config';
import {
  askForRefund,
  confirmRefund,
  refundStanding,
  requestReview,
  syncPayment,
  type ApprovedRefund,
  type LibraryGame,
  type RefundAnswer,
  type RefundStanding,
  type ReviewPath,
  type WhyNot,
} from '@sp/db';
import { acceptRequestId, readableText, REQUEST_ID_HEADER, type Logger } from '@sp/domain';
import { formatPlaytime } from '@sp/emails';
import { formatDate, formatMoney, formatTime, type DateContext } from '@sp/ui/format';
import type postgres from 'postgres';
import { z } from 'zod';

import { checkoutDeps, type CheckoutDeps } from './checkout';
import { errorResponse, readJsonBody } from './http';
import { REFUND_MESSAGE_MAX, sentBackText } from './library-paths';
import { requestLogger } from './log';
import { readerDateContext, readerTimeZone } from './reader';
import { currentSession } from './session';
import { tooManyTries } from './too-many';

/**
 * Refunds, as a buyer asks for them in the library (plan 6.6, design 7.2 Refund flow, Refund Policy 5
 * to 8). The rules decide in the database (`askForRefund`); a page only shows what they said, and what
 * it sends back is never believed.
 */

export interface RefundDeps extends Pick<
  CheckoutDeps,
  'sql' | 'sessions' | 'limiter' | 'queue' | 'stripe' | 'clientIp' | 'clock' | 'logger'
> {
  /** How the reader reads dates. */
  dates: () => Promise<DateContext>;
  /** Where the reader's days end; null when their browser never said. */
  timeZone: () => Promise<string | null>;
}

const webDeps = (): RefundDeps => ({
  ...checkoutDeps(),
  dates: readerDateContext,
  timeZone: readerTimeZone,
});

/** What the dialog shows, ready to be read. */
export type RefundView =
  /** All of it goes back once they confirm; `withdrawal` when that is their right by law. */
  | { answer: 'refund'; withdrawal: boolean; amount: string; keepsGame: boolean }
  /** `until` when a person takes over. */
  | { answer: 'sync'; devices: string[]; until: string }
  | { answer: 'decline'; why: WhyNot; windowDays: number; maxPlay: string }
  | { answer: 'in_review'; path: ReviewPath; days: number }
  | { answer: 'approved'; keepsGame: boolean }
  /** `emailed` when we have asked them how else to pay. */
  | { answer: 'sent_back'; emailed: boolean }
  | { answer: 'refunded' | 'disputed' | 'no_order' };

const dayAndTime = (at: Date, dates: DateContext) =>
  `${formatDate(at, dates)}, ${formatTime(at, dates)}`;

export function refundView(answer: RefundAnswer | ApprovedRefund, dates: DateContext): RefundView {
  switch (answer.answer) {
    case 'refund':
      return {
        answer: 'refund',
        withdrawal: answer.reason === 'withdrawal',
        amount: formatMoney(answer.cents),
        keepsGame: answer.keepsGame,
      };
    case 'sync':
      return {
        answer: 'sync',
        devices: answer.devices,
        until: dayAndTime(answer.reviewAt, dates),
      };
    case 'decline': {
      const { why, windowDays, maxPlayMinutes } = answer;
      return { answer: 'decline', why, windowDays, maxPlay: formatPlaytime(maxPlayMinutes) };
    }
    case 'in_review':
      return { answer: 'in_review', path: answer.path, days: REFUND_REVIEW_DAYS };
    case 'approved':
      return { answer: 'approved', keepsGame: answer.keepsGame };
    case 'sent_back':
      return { answer: 'sent_back', emailed: answer.emailed };
    default:
      return { answer: answer.answer };
  }
}

/** What the library says beside "Request refund" (design 7.2 Library item: its eligibility line). */
export function refundLine(standing: RefundStanding, dates: DateContext): string {
  switch (standing.stands) {
    case 'withdraw':
      return 'You can withdraw from this order and get all of your money back.';
    case 'open':
      return `Full refund until ${dayAndTime(standing.until, dates)} if you’ve played for less than ${formatPlaytime(standing.maxPlayMinutes)}.`;
    case 'with_buyer':
      return `You asked for a refund on ${formatDate(standing.askedAt, dates)}. You can go on with it until ${dayAndTime(standing.until, dates)}.`;
    case 'with_us':
      switch (standing.path) {
        case 'no_playtime':
          return 'We still can’t see your playtime, so a person will look at your refund request. We’ll email you when it’s decided.';
        case 'unclear_playtime':
          return 'We couldn’t count all of your playtime, so a person will look at your refund request. We’ll email you when it’s decided.';
        default:
          return `Refund requested on ${formatDate(standing.askedAt, dates)}. We’ll email you when it’s decided, usually within ${REFUND_REVIEW_DAYS} days.`;
      }
    case 'sent_back':
      return sentBackText(standing.emailed);
    case 'over':
      return `${OVER[standing.why](standing)} If the game doesn’t work, you can still ask.`;
  }
}

const OVER: Record<WhyNot, (order: { windowDays: number; maxPlayMinutes: number }) => string> = {
  too_late: ({ windowDays }) => `The ${windowDays} days for a refund are over.`,
  played_too_long: ({ maxPlayMinutes }) =>
    `You’ve played for ${formatPlaytime(maxPlayMinutes)} or more.`,
  part_refunded: () => 'Part of this order was refunded.',
};

/** Whether there is anything to press: not while somebody else is at it. */
export const canAskFor = ({ stands }: RefundStanding): boolean =>
  stands !== 'with_us' && stands !== 'sent_back';

/**
 * How a refund stands of each game that somebody paid for, by the order's ID: also of a copy that we
 * paused or ended, since the two ways to a person stay open (Refund Policy 7.1). There is none for
 * money that is back, or with the bank.
 */
export async function refundStandings(
  sql: postgres.Sql,
  userId: string,
  games: readonly LibraryGame[],
  timeZone: string | null,
  now: Date = new Date(),
): Promise<Map<string, RefundStanding>> {
  const standings = await Promise.all(
    games.map(async ({ order }) => {
      if (!order) return [];
      const standing = await refundStanding(sql, { userId, orderId: order.id, timeZone }, now);
      return standing ? [[order.id, standing] as const] : [];
    }),
  );
  return new Map(standings.flat());
}

const aboutOrder = z.object({ order: z.uuid() });
const told = aboutOrder.extend({
  path: z.enum(['not_working', 'legal_rights']),
  message: z
    .string()
    .max(REFUND_MESSAGE_MAX)
    .transform((text) => readableText(text).trim())
    .refine((text) => text !== ''),
  /** The box that is ticked beforehand: the crash logs and system details go along (Policy 7.4). */
  details: z.boolean(),
});

interface Act {
  deps: RefundDeps;
  userId: string;
  timeZone: string | null;
  now: Date;
  requestId: string;
  log: Logger;
}

/** One thing that the dialog asks: who may ask, how often, and the answer to be shown. */
function refundRoute<Body>(
  step: 'ask' | 'confirm' | 'tell',
  body: z.ZodType<Body>,
  act: (body: Body, context: Act) => Promise<RefundAnswer | ApprovedRefund>,
  getDeps: () => RefundDeps,
) {
  return async (request: Request): Promise<Response> => {
    const deps = getDeps();
    const { headers } = request;
    const session = await currentSession(headers, deps.sessions);
    if (!session) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Nothing was sent.');
    }
    const read = await readJsonBody(request, 32_768);
    if (!read.ok) return read.response;
    const parsed = body.safeParse(read.value);
    if (!parsed.success) {
      return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
    }
    const now = deps.clock?.() ?? new Date();
    const { userId } = session;
    const ip = deps.clientIp(headers);
    const limit = await deps.limiter.check('refund.ask', { ip, account: userId }, now);
    if (!limit.allowed) {
      const { retryAfterSeconds } = limit;
      return errorResponse(request, 429, 'rate_limited', tooManyTries(retryAfterSeconds), {
        'Retry-After': String(retryAfterSeconds),
      });
    }
    const log = requestLogger(headers, deps.logger);
    const requestId = acceptRequestId(headers.get(REQUEST_ID_HEADER));
    const timeZone = await deps.timeZone();
    const answer = await act(parsed.data, { deps, userId, timeZone, now, requestId, log });
    // Neither who asks nor what they wrote.
    log.info({ event: 'library.refund', step, outcome: answer.answer }, 'asked about a refund');
    return Response.json(refundView(answer, await deps.dates()), {
      headers: { 'Cache-Control': 'no-store' },
    });
  };
}

/** For how long the page waits for Stripe to take a refund, which is decided either way. */
const PATIENCE_MS = 4_000;

/** Sends an approved refund to Stripe. When that gives no answer, the worker's sweep sends it. */
async function sendNow(
  { paymentIntentId }: ApprovedRefund,
  { deps: { sql, stripe, queue, clock }, requestId, log }: Act,
): Promise<void> {
  if (!paymentIntentId || !stripe) return;
  const sent = queue()
    .then((takesMail) =>
      syncPayment(
        { sql, stripe, queue: takesMail, ...(clock ? { clock } : {}) },
        { paymentIntentId },
        requestId,
      ),
    )
    .then(() => undefined)
    .catch((error: unknown) => {
      log.warn({ event: 'library.refund_waits', err: error }, 'a refund waits for the sweep');
    });
  await Promise.race([sent, new Promise<void>((resolve) => setTimeout(resolve, PATIENCE_MS))]);
}

/** `POST { order }`: "Request refund". That is the moment that counts (Refund Policy 3.4). */
export const askRoute = (getDeps: () => RefundDeps = webDeps) =>
  refundRoute(
    'ask',
    aboutOrder,
    ({ order: orderId }, { deps, userId, timeZone, now }) =>
      askForRefund(deps.sql, { userId, orderId, timeZone }, now),
    getDeps,
  );

/** `POST { order }`: they take it. The rules are asked once more, and then the money moves. */
export const confirmRoute = (getDeps: () => RefundDeps = webDeps) =>
  refundRoute(
    'confirm',
    aboutOrder,
    async ({ order: orderId }, context) => {
      const { deps, userId, timeZone, now } = context;
      const answer = await confirmRefund(deps.sql, { userId, orderId, timeZone }, now);
      if (answer.answer === 'approved') await sendNow(answer, context);
      return answer;
    },
    getDeps,
  );

/** `POST { order, path, message, details }`: "The game doesn't work" or "Legal rights". */
export const tellRoute = (getDeps: () => RefundDeps = webDeps) =>
  refundRoute(
    'tell',
    told,
    ({ order: orderId, path, message, details: withDetails }, { deps, userId, now }) =>
      requestReview(deps.sql, { userId, orderId, path, message, withDetails }, now),
    getDeps,
  );
