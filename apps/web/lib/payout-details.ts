import {
  COUNTRIES,
  IBAN_COUNTRIES,
  IBAN_NOT_ALWAYS,
  NO_PAYOUT_COUNTRIES,
  US_ACCOUNT_COUNTRIES,
} from '@sp/config';
import { SANCTIONED_NAMES } from '@sp/config/screening';
import {
  confirmPayoutDetails,
  haveTheseDetails,
  payoutDetailsLinkState,
  savePayoutDetails,
  type BankChangeNotice,
  type DetailsLink,
  type PayoutDetailsKeys,
  type RateLimiter,
  type SessionStore,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  accountCountry,
  bankDetailsSchema,
  enteredAccount,
  listScreener,
  payeeNameOf,
  PAYOUT_DETAILS_PATH,
  payoutDetailsLink,
  REQUEST_ID_HEADER,
  type BankKind,
  type PayeeScreener,
} from '@sp/domain';
import { holdNotice } from '@sp/emails';
import type postgres from 'postgres';
import { z } from 'zod';

import { requestClientIp } from './client-ip';
import { countryName } from './countries';
import { currentCreator } from './creator';
import { webRateLimiter, webSessionStore, webSql } from './db';
import { webPublicOrigin } from './env';
import { errorResponse, readFormBody, readJsonBody } from './http';
import { requestLogger } from './log';
import { webMessageQueue } from './message-queue';
import { webPayoutKeys, webSealing } from './sealing';
import { currentSession, isFreshSignIn } from './session';
import { tooManyTries } from './too-many';
import { tokenQuery } from './unsubscribe';

/**
 * Whose account a creator is paid to, as they say it on their dashboard (plan 7.4, P10; Creator Terms
 * 16). Saving asks for a sign-in of a moment ago, because it decides where the money goes. It then sends
 * a link to their address, and the page behind it has one button.
 */
export interface PayoutDetailsDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  queue: () => Promise<TransactionalQueue>;
  limiter: RateLimiter;
  keys: PayoutDetailsKeys;
  screener: PayeeScreener;
  /** PUBLIC_ORIGIN, for the notice's link to the dashboard. */
  origin: string;
  clientIp: (headers: Headers) => string | null;
  clock?: () => Date;
}

/** Where the form posts, and where the button behind the link does. */
export const PAYOUT_DETAILS_SAVE_PATH = `${PAYOUT_DETAILS_PATH}/save`;
export const PAYOUT_DETAILS_CONFIRM_PATH = `${PAYOUT_DETAILS_PATH}/confirm`;

const webDeps = (): PayoutDetailsDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  queue: webMessageQueue,
  limiter: webRateLimiter(),
  keys: webPayoutKeys(),
  screener: listScreener(SANCTIONED_NAMES),
  origin: webPublicOrigin(),
  clientIp: requestClientIp,
});

/** A country as the form offers it. */
export interface PayoutCountry {
  code: string;
  name: string;
  /** How accounts there are named. */
  kind: BankKind;
  /** Another way that will do there. */
  also: BankKind | null;
  /** Sanctions law keeps us from sending money there. */
  blocked: boolean;
}

/** How accounts in a country are named. Where that is an IBAN or the US way, nothing else will do. */
const accountKindIn = (code: string): BankKind =>
  IBAN_COUNTRIES.has(code) ? 'iban' : US_ACCOUNT_COUNTRIES.has(code) ? 'us' : 'swift';

const isNamedSo = (country: string, kind: BankKind): boolean =>
  kind === accountKindIn(country) || (kind === 'swift' && IBAN_NOT_ALWAYS.has(country));

/** Every country by its English name. */
export const payoutCountries = (): PayoutCountry[] =>
  COUNTRIES.map((code) => ({
    ...{ code, name: countryName(code), kind: accountKindIn(code) },
    also: IBAN_NOT_ALWAYS.has(code) ? ('swift' as const) : null,
    blocked: NO_PAYOUT_COUNTRIES.has(code),
  })).sort((a, b) => a.name.localeCompare(b.name, 'en'));

const typed = z.strictObject({
  name: z.string().max(400),
  country: z.string().max(2),
  bank: z.record(z.string(), z.string().max(100)),
});

/** What somebody is told whose details were not taken, and by which HTTP status. */
const REFUSED = {
  bad_name: [400, 'Enter the name that the account is in, as your bank has it.'],
  bad_country: [400, 'Choose a country.'],
  bad_account: [400, 'That isn’t a bank account we can pay to. Check it against your bank’s app.'],
  blocked_country: [422, 'We can’t send payouts to this country yet.'],
  blocked_account: [422, 'We can’t send payouts to a bank in that country yet.'],
  nothing_earned: [409, 'We ask for this once you have earned something.'],
  unchanged: [409, 'We have exactly these details already.'],
  email_stopped: [
    409,
    'Our emails don’t reach you, so the link to confirm this wouldn’t either. Give us another address in Settings first.',
  ],
  signed_out: [401, 'You’re signed out. Sign in again.'],
  sign_in_again: [403, 'It’s a while since you signed in. Sign in again.'],
} as const satisfies Record<string, readonly [status: number, says: string]>;

/** Past the limit on what sends an email: it can be somebody else in the account who used it up. */
const NOT_YOU = 'If somebody else is in your account, reply to one of our emails.';

export function payoutDetailsRoutes(getDeps: () => PayoutDetailsDeps = webDeps) {
  const timeOf = (deps: PayoutDetailsDeps) => (deps.clock ?? (() => new Date()))();
  const noticeOf =
    ({ origin }: PayoutDetailsDeps): BankChangeNotice =>
    (about) =>
      holdNotice({ reason: 'bank_change', ...about, origin });
  return {
    /** POST `{ name, country, bank }` from the form: answers what the link does that is on its way. */
    save: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const now = timeOf(deps);
      const refuse = (code: keyof typeof REFUSED) =>
        errorResponse(request, REFUSED[code][0], code, REFUSED[code][1]);
      const [creator, session] = await Promise.all([
        currentCreator(request.headers, deps),
        currentSession(request.headers, deps.sessions),
      ]);
      if (!creator || !session) return refuse('signed_out');
      const { creatorId } = creator;
      const body = await readJsonBody(request, 4096);
      if (!body.ok) return body.response;
      const fields = typed.safeParse(body.value).data;
      const name = payeeNameOf(fields?.name ?? '');
      if (!name) return refuse('bad_name');
      const country = fields?.country ?? '';
      if (!COUNTRIES.includes(country)) return refuse('bad_country');
      const read = bankDetailsSchema.safeParse(fields?.bank);
      const bank = read.success ? enteredAccount(read.data) : null;
      // One account is given in one way, so that two accounts of ours with it are found out (12.3).
      if (!bank || !isNamedSo(accountCountry(bank), bank.kind)) return refuse('bad_account');
      if (!isFreshSignIn(session, now)) return refuse('sign_in_again');
      const ip = deps.clientIp(request.headers);
      const over = (retryAfterSeconds: number, more = '') =>
        errorResponse(
          request,
          429,
          'rate_limited',
          `${tooManyTries(retryAfterSeconds)} ${more}`.trim(),
        );
      const tries = await deps.limiter.check(
        'payout_details.try',
        { ip, account: session.id },
        now,
      );
      if (!tries.allowed) return over(tries.retryAfterSeconds);
      const given = { creatorId, name, country, bank };
      // Nothing is sent for these, so they use up none of the emails that there are in a day.
      if (await haveTheseDetails(deps.sql, deps.keys, given)) return refuse('unchanged');
      const saves = await deps.limiter.check(
        'payout_details.save',
        { ip, account: session.id },
        now,
      );
      if (!saves.allowed) return over(saves.retryAfterSeconds);
      const emails = await deps.limiter.check(
        'payout_details.emails',
        { ip: null, account: creatorId },
        now,
      );
      if (!emails.allowed) return over(emails.retryAfterSeconds, NOT_YOU);
      const outcome = await savePayoutDetails(deps.sql, await deps.queue(), deps, {
        ...given,
        requestId: acceptRequestId(request.headers.get(REQUEST_ID_HEADER)),
        now,
      });
      if (outcome !== 'first_link_sent' && outcome !== 'link_sent') return refuse(outcome);
      // Which outcome, and never what was typed.
      requestLogger(request.headers).info(
        { event: 'payout_details.save', outcome },
        'payout details given',
      );
      return Response.json({ outcome }, { headers: { 'Cache-Control': 'no-store' } });
    },

    /** POST `t` from the page behind the link, which then says where the link stands. */
    confirm: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 2048);
      if (!form.ok) return form.response;
      const token = form.value.get('t');
      const deps = getDeps();
      const { sealing } = deps.keys;
      const messageId = payoutDetailsLink.read(sealing, token);
      const creator = await currentCreator(request.headers, deps);
      if (messageId && creator) {
        const { creatorId } = creator;
        const outcome = await confirmPayoutDetails(
          deps.sql,
          await deps.queue(),
          { sealing, screener: deps.screener, notice: noticeOf(deps) },
          {
            ...{ messageId, creatorId, now: timeOf(deps) },
            requestId: acceptRequestId(request.headers.get(REQUEST_ID_HEADER)),
          },
        );
        requestLogger(request.headers).info(
          { event: 'payout_details.confirm', outcome },
          'link to new payout details used',
        );
      }
      return new Response(null, {
        status: 303,
        headers: {
          Location: `${PAYOUT_DETAILS_PATH}${tokenQuery(token)}`,
          'Cache-Control': 'no-store',
        },
      });
    },
  };
}

/** Where a link to new details stands for the creator who opened it; null if it is not ours. */
export async function openedDetailsLink(
  token: string | null,
  creatorId: string,
  now: Date = new Date(),
): Promise<DetailsLink | null> {
  const [sql, sealing] = [webSql(), webSealing()];
  const messageId = payoutDetailsLink.read(sealing, token);
  if (messageId === null) return null;
  return payoutDetailsLinkState(sql, sealing, { messageId, creatorId, now });
}
