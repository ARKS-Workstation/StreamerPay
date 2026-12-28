import {
  approveBatch,
  exportAgain,
  letFirstPayoutGo,
  markPayoutArrived,
  markPayoutFailed,
  markPayoutsPaid,
  payoutBatch,
  refreshDraft,
  takeBankFile,
  type Founder,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  batchName,
  mentionsAccount,
  REQUEST_ID_HEADER,
  type Keyring,
} from '@sp/domain';
import { payoutArrivedNotice, payoutFailedNotice } from '@sp/emails';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { errorResponse } from './http';
import { webMessageQueue } from './message-queue';
import { askPasskey, passkeyAnswer } from './passkey-check';
import { webSealing } from './sealing';

/**
 * What founders do with a payout batch (plan 7.2, 7.3, 14.2; design 8.2). Whatever sends money, or sends
 * it once more, asks for the passkey (`askPasskey`): approving a batch, its bank file, the marks, and
 * letting a first payout go. Each says what its page showed the founder, and nothing is done when that is
 * not so any more. Everything is audited where it is done (`@sp/db`).
 */

export interface PayoutDeps extends ConsoleDeps {
  /** Takes the job that hands a batch over, and the emails to streamers. */
  queue: () => Promise<TransactionalQueue>;
  /** Opens a bank file for the founder who downloads it. */
  sealing: () => Keyring;
}

const webPayoutDeps = (): PayoutDeps => ({
  ...webConsoleDeps(),
  queue: webMessageQueue,
  sealing: webSealing,
});

/** Why nothing was done, by what became of the batch meanwhile. */
const REFUSED = {
  not_found: [404, 'There is no such batch.'],
  not_a_draft: [409, 'Somebody approved this batch meanwhile. Reload to see where it is.'],
  changed: [
    409,
    'Something changed since this page was opened, so nothing was approved. Look at the new figures, then approve them.',
  ],
  empty: [409, 'There is nobody to pay in this batch.'],
  closed: [409, 'Every transfer in this batch is marked by now. Close this to see how.'],
  not_open: [
    409,
    'Our bank has made some of its transfers, so another file would pay those twice. Close this to see which.',
  ],
  taken_meanwhile: [
    409,
    'Another founder downloaded the bank file since this page was opened. Close this to see who, and ask them whether our bank has it.',
  ],
  no_file: [
    409,
    'This file is gone: it was downloaded, or its hour is over. Close this to see which.',
  ],
  marked_meanwhile: [
    409,
    'Somebody marked some of these transfers meanwhile, so nothing was marked. Close this to see which.',
  ],
  changed_meanwhile: [
    409,
    'Something happened to this payout since the page was opened, so nothing was marked. Close this to see what.',
  ],
  not_left: [
    409,
    'Nobody has downloaded the bank file yet, so our bank can’t have made this transfer.',
  ],
  names_account: [
    422,
    'Leave out account numbers and other long numbers. They would stay in our records.',
  ],
  bad_fee: [422, 'Write the amount like 12.50, or leave it empty.'],
  no_creator: [404, 'There is no such creator.'],
  accepted_before: [409, 'Another founder let this payout go already.'],
  too_early: [409, 'Their first sale cleared less than 90 days ago.'],
} as const satisfies Record<string, readonly [status: number, says: string]>;

const refuse = (request: Request, code: keyof typeof REFUSED): Response =>
  errorResponse(request, REFUSED[code][0], code, REFUSED[code][1]);

const done = (body: object = {}): Response =>
  Response.json(body, { headers: { 'Cache-Control': 'no-store' } });

const uuid = z.string().uuid();
const passkey = passkeyAnswer.optional();
/** A moment that the page showed, as it came with the page; null for one that had not come yet. */
const moment = z.string().datetime({ precision: 3 }).nullable();
const dateOf = (at: string | null): Date | null => (at === null ? null : new Date(at));

/** What a founder typed as an amount in US dollars, in cents; null if it is not one. */
export function centsTyped(text: string): bigint | null {
  const [, dollars, cents = '00'] = /^\$?\s?(\d{1,5})(?:\.(\d{2}))?$/.exec(text.trim()) ?? [];
  return dollars ? BigInt(dollars + cents) : null;
}

interface Action<Body> {
  request: Request;
  id: string;
  body: Body;
  founder: Founder;
  deps: PayoutDeps;
  now: Date;
}

/** The payout routes, for `app/console/api/payouts`. */
export function payoutRoutes(getDeps: () => PayoutDeps = webPayoutDeps) {
  /** A route for a signed-in founder, with the ID in its address and a body of this shape. */
  const action =
    <Body>(shape: z.ZodType<Body>, run: (action: Action<Body>) => Promise<Response>) =>
    (request: Request, id: string): Promise<Response> =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(request, shape);
        if (!body.ok) return body.response;
        if (!uuid.safeParse(id).success) return refuse(request, 'not_found');
        const now = (deps.clock ?? (() => new Date()))();
        return run({ request, id, body: body.value, founder, deps, now });
      }, getDeps)(request, {});

  const requestId = (request: Request) => acceptRequestId(request.headers.get(REQUEST_ID_HEADER));
  const results = async ({ request, founder, deps, now }: Action<unknown>) => ({
    queue: await deps.queue(),
    actor: `founder:${founder.userId}`,
    requestId: requestId(request),
    now,
  });

  return {
    /** POST `{}`: works a draft out again. Answers whether anything in it changed. */
    refresh: action(z.strictObject({}), async ({ request, id, founder, deps, now }) => {
      const result = await refreshDraft(deps.sql, {
        batchId: id,
        founderId: founder.userId,
        now,
      });
      return result === 'not_a_draft'
        ? refuse(request, result)
        : done({ changed: result === 'changed' });
    }),

    /** POST `{ digest, passkey }`: approves the batch that the founder looked at, and no other. */
    approve: action(
      z.strictObject({ digest: z.string().regex(/^[0-9a-f]{64}$/), passkey }),
      async ({ request, id, body, founder, deps, now }) => {
        const { digest } = body;
        if (!body.passkey) {
          // Before anybody signs for figures that are not those of the batch any more.
          const batch = await payoutBatch(deps.sql, id, now);
          if (!batch) return refuse(request, 'not_found');
          if (batch.status !== 'draft') return refuse(request, 'not_a_draft');
          if (batch.digest !== digest) return refuse(request, 'changed');
        }
        const change = { action: 'payout_batch.approve', input: { batch: id, digest } };
        const asked = await askPasskey(request, deps, founder, change, body.passkey, now);
        if (asked) return asked;
        const result = await approveBatch(deps.sql, await deps.queue(), {
          ...{ batchId: id, digest, founderId: founder.userId },
          ...{ requestId: requestId(request), now },
        });
        return result === 'approved' ? done() : refuse(request, result);
      },
    ),

    /** POST `{ taken, passkey }`: has the bank file made again, or the hand-over tried again. */
    handOver: action(
      z.strictObject({ taken: moment, passkey }),
      async ({ request, id, body, founder, deps, now }) => {
        const { taken } = body;
        const change = { action: 'payout_batch.export_again', input: { batch: id, taken } };
        const asked = await askPasskey(request, deps, founder, change, body.passkey, now);
        if (asked) return asked;
        const result = await exportAgain(deps.sql, await deps.queue(), {
          ...{ batchId: id, founderId: founder.userId, seen: { fileTakenAt: dateOf(taken) } },
          ...{ requestId: requestId(request), now },
        });
        if (result === 'queued') return done();
        return refuse(request, result === 'changed' ? 'taken_meanwhile' : result);
      },
    ),

    /**
     * POST `{ taken, passkey }`: gives the bank file, once. Its text comes as JSON, for the page to
     * save. `taken` is when one was last taken along, as the founder knows it.
     */
    file: action(
      z.strictObject({ taken: moment, passkey }),
      async ({ request, id, body, founder, deps, now }) => {
        const { taken } = body;
        const change = { action: 'payout_batch.download', input: { batch: id, taken } };
        const asked = await askPasskey(request, deps, founder, change, body.passkey, now);
        if (asked) return asked;
        const file = await takeBankFile(deps.sql, deps.sealing(), {
          ...{ batchId: id, founderId: founder.userId, seen: { fileTakenAt: dateOf(taken) }, now },
        });
        if (file === 'none') return refuse(request, 'no_file');
        if (file === 'changed') return refuse(request, 'taken_meanwhile');
        if ('onHold' in file) {
          const names = file.onHold.slice(0, 5).join(', ');
          const says = `The money of ${names} is on hold by now, and the file would pay it. Take them out of the batch, or end the hold.`;
          return errorResponse(request, 409, 'on_hold', says);
        }
        if ('takenBack' in file) {
          const names = file.takenBack.slice(0, 5).join(', ');
          const what = file.left
            ? 'Mark their transfer as failed, since it was not sent.'
            : 'Take them out of the batch.';
          const says = `A founder took back sales of ${names}, and the file would still pay them. ${what}`;
          return errorResponse(request, 409, 'taken_back', says);
        }
        if ('failedDetails' in file) {
          const names = file.failedDetails.slice(0, 5).join(', ');
          const says = `The bank details of ${names} didn’t work before, and the file would pay to them. Take them out of the batch.`;
          return errorResponse(request, 409, 'failed_details', says);
        }
        return done(file);
      },
    ),

    /** POST `{ payout, reference, transfers, cents, passkey }`: marks the open transfers, or one. */
    paid: action(
      z.strictObject({
        payout: uuid.nullable(),
        reference: plainText(100),
        transfers: z.number().int().positive(),
        cents: z.string().regex(/^[1-9]\d{0,14}$/),
        passkey,
      }),
      async (asked) => {
        const { request, id, deps, founder, now } = asked;
        const { passkey: answer, ...input } = asked.body;
        const change = { action: 'payout_batch.paid', input: { batch: id, ...input } };
        const unconfirmed = await askPasskey(request, deps, founder, change, answer, now);
        if (unconfirmed) return unconfirmed;
        const result = await markPayoutsPaid(deps.sql, await results(asked), {
          batchId: id,
          payoutId: input.payout,
          reference: input.reference,
          seen: { transfers: input.transfers, cents: BigInt(input.cents) },
        });
        if (result === 'marked') return done();
        return refuse(request, result === 'changed' ? 'marked_meanwhile' : result);
      },
    ),

    /**
     * POST `{ status, left, failure, reason, newDetails, fee, passkey }` for one payout, by its own ID.
     * `status` and `left` are how the founder saw it when they decided.
     */
    failed: action(
      z.strictObject({
        status: z.enum(['included', 'exported', 'paid']),
        left: moment,
        failure: z.enum(['returned', 'not_sent']),
        reason: plainText(300),
        newDetails: z.boolean(),
        fee: z.string().max(20),
        passkey,
      }),
      async (asked) => {
        const { request, id, deps, founder, now } = asked;
        const { passkey: answer, ...input } = asked.body;
        const feeCents = input.fee.trim() === '' ? 0n : centsTyped(input.fee);
        if (feeCents === null) return refuse(request, 'bad_fee');
        const { status, left, failure, reason, newDetails } = input;
        if (mentionsAccount(reason)) return refuse(request, 'names_account');
        const change = { action: 'payout.failed', input: { payout: id, ...input } };
        const unconfirmed = await askPasskey(request, deps, founder, change, answer, now);
        if (unconfirmed) return unconfirmed;
        const result = await markPayoutFailed(deps.sql, await results(asked), {
          ...{ payoutId: id, failure, reason, newDetails, feeCents },
          seen: { status, leftAt: dateOf(left) },
          notice: (payout) => payoutFailedNotice({ ...payout, origin: deps.origin }),
        });
        if (result === 'marked') return done();
        return refuse(request, result === 'changed' ? 'changed_meanwhile' : result);
      },
    ),

    /**
     * POST `{ failedAt, reference, reason, passkey }` for one payout, by its own ID: it did arrive, though
     * it was marked as failed at that moment.
     */
    arrived: action(
      z.strictObject({
        failedAt: z.string().datetime({ precision: 3 }),
        reference: plainText(100),
        reason: plainText(500),
        passkey,
      }),
      async (asked) => {
        const { request, id, deps, founder, now } = asked;
        const { passkey: answer, ...input } = asked.body;
        if (mentionsAccount(input.reason)) return refuse(request, 'names_account');
        const change = { action: 'payout.arrived', input: { payout: id, ...input } };
        const unconfirmed = await askPasskey(request, deps, founder, change, answer, now);
        if (unconfirmed) return unconfirmed;
        const result = await markPayoutArrived(deps.sql, await results(asked), {
          ...{ payoutId: id, reference: input.reference, reason: input.reason },
          failedAt: new Date(input.failedAt),
          notice: (payout) => payoutArrivedNotice({ ...payout, origin: deps.origin }),
        });
        if (result === 'marked') return done();
        if (typeof result === 'string') {
          return refuse(request, result === 'changed' ? 'changed_meanwhile' : result);
        }
        const says = `Batch ${batchName(result.again)} pays this money again. Take them out of that one first. If its transfer has left too, they get the money twice: ask our bank to stop it.`;
        return errorResponse(request, 409, 'paid_again', says);
      },
    ),

    /** POST `{ reason, passkey }` for a creator, by their ID: lets a first payout go without 3 buyers. */
    letGo: action(
      z.strictObject({ reason: plainText(500), passkey }),
      async ({ request, id, body, founder, deps, now }) => {
        const { reason } = body;
        const change = {
          action: 'creator.first_payout_by_hand',
          input: { creator: id, reason },
        };
        const asked = await askPasskey(request, deps, founder, change, body.passkey, now);
        if (asked) return asked;
        const letting = { creatorId: id, founderId: founder.userId, reason, now };
        const result = await letFirstPayoutGo(deps.sql, letting);
        if (result === 'accepted') return done();
        return refuse(request, result === 'not_found' ? 'no_creator' : result);
      },
    ),
  };
}
