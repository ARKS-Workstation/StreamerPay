import { SIGN_IN_CODE_SECONDS } from '@sp/config';
import {
  addSignInCode,
  readSentCode,
  redeemSignInCode,
  type RateLimiter,
  type SessionStore,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  isEmailSyntaxOk,
  isSignInCode,
  isUuid,
  loadKeyrings,
  newSignInCodeHash,
  normalizeEmail,
  REQUEST_ID_HEADER,
  uuidv7,
  type Keyring,
  type Logger,
} from '@sp/domain';
import type postgres from 'postgres';

import {
  SENT_AGAIN,
  SENT_PARAM,
  SIGN_IN_ACTION,
  WRONG_PARAM,
  type EnterCodeAnswer,
  type SendCodeAnswer,
} from '../sign-in-ui/email-code';
import { botCheckWidget, type BotCheckWidget } from './bot-check';
import { botCheckOf, type CheckBot } from './bot-check-token';
import { requestClientIp } from './client-ip';
import { webRateLimiter, webSessionStore, webSql } from './db';
import { byScript, goTo, readFormBody } from './http';
import { oneParam } from './join';
import { requestLogger } from './log';
import { webMessageQueue } from './message-queue';
import { sameSitePath } from './paths';
import { startSession, withCookie } from './session';

/**
 * Signing in with a code from an email (plan 6.1 step 2, 3.10, P5; Buyer Terms 4.2 to 4.9): at the
 * checkout, and on `/activate` for whoever bought a game. One route sends the code and the other
 * takes it, and the page that asked gets the person back. Asking is answered the same whoever's
 * address it is, and so is the work behind it, so nobody can ask us who has an account.
 */
export interface EmailSignInDeps {
  sql: postgres.Sql;
  queue: () => Promise<TransactionalQueue>;
  limiter: RateLimiter;
  sessions: SessionStore;
  /** The keys the codes are made with, which the worker has too. */
  sealing: Keyring;
  clientIp: (headers: Headers) => string | null;
  checkBot: CheckBot;
  clock?: () => Date;
  logger?: Logger;
}

let sealing: Keyring | undefined;

const webDeps = (): EmailSignInDeps => ({
  sql: webSql(),
  queue: webMessageQueue,
  limiter: webRateLimiter(),
  sessions: webSessionStore(),
  sealing: (sealing ??= loadKeyrings().sealing),
  clientIp: requestClientIp,
  checkBot: botCheckOf(SIGN_IN_ACTION),
});

const answer = (body: SendCodeAnswer | EnterCodeAnswer): Response =>
  Response.json(body, {
    status: body.status === 'rate_limited' ? 429 : 200,
    headers: {
      'Cache-Control': 'no-store',
      ...(body.status === 'rate_limited' ? { 'Retry-After': String(body.retryAfterSeconds) } : {}),
    },
  });

/** The page that asked, without what it had in its address of an earlier code. */
function pageOf(form: URLSearchParams): string {
  const [path = '/'] = sameSitePath(form.get('page')).split(/[?#]/, 1);
  return path;
}

const withQuery = (page: string, query: Record<string, string>): string =>
  `${page}?${new URLSearchParams(query)}`;

/** The two route handlers, for `app/sign-in`. */
export function emailSignInRoutes(getDeps: () => EmailSignInDeps = webDeps) {
  const timeOf = (deps: EmailSignInDeps) => (deps.clock ?? (() => new Date()))();

  return {
    /**
     * POST `email`, or `sent` with the ID of an earlier code for another to the same address; the
     * bot check's `token`; and `page`, where it was asked.
     */
    send: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 4096);
      if (!form.ok) return form.response;
      const field = (name: string) => form.value.get(name)?.trim() ?? '';
      // Sent before the page's script was running, or without one: there is no bot check in it, so
      // it cannot be taken. The page says so and asks again.
      if (!byScript(request)) {
        return goTo(withQuery(pageOf(form.value), { [SENT_PARAM]: SENT_AGAIN }));
      }

      const deps = getDeps();
      const now = timeOf(deps);
      const log = requestLogger(request.headers, deps.logger);
      const ip = deps.clientIp(request.headers);
      const network = await deps.limiter.check('email_code.send', { ip }, now);
      if (!network.allowed) {
        return answer({ status: 'rate_limited', retryAfterSeconds: network.retryAfterSeconds });
      }
      const earlier = field('sent');
      const code = isUuid(earlier) ? await readSentCode(deps.sql, earlier, now) : null;
      if (earlier && !code) return answer({ status: 'stale' });
      const email = code?.email ?? field('email');
      if (!isEmailSyntaxOk(email)) return answer({ status: 'bad_email' });

      const check = await deps.checkBot(field('token'), ip);
      if (!check.success) {
        const ours = check.reason === 'unavailable' || check.reason === 'misconfigured';
        log[ours ? 'error' : 'info'](
          { event: 'sign_in.bot_check', reason: check.reason },
          'no sign-in code sent',
        );
        return answer({ status: ours ? 'unavailable' : 'bot_check' });
      }
      const account = normalizeEmail(email);
      const address = await deps.limiter.check('email_code.address', { ip, account }, now);
      if (!address.allowed) {
        return answer({ status: 'rate_limited', retryAfterSeconds: address.retryAfterSeconds });
      }

      const id = uuidv7();
      await addSignInCode(deps.sql, await deps.queue(), {
        id,
        email,
        codeHash: newSignInCodeHash(deps.sealing, id),
        requestId: acceptRequestId(request.headers.get(REQUEST_ID_HEADER)),
        now,
      });
      log.info({ event: 'sign_in.code_sent' }, 'sign-in code queued');
      return answer({ status: 'sent', id });
    },

    /**
     * POST `sent`, the ID of a code, `code`, what was typed, and `page`. The right one signs the
     * browser in, with an account made for whoever had none. It works without JavaScript too.
     */
    enter: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 4096);
      if (!form.ok) return form.response;
      const page = pageOf(form.value);
      const id = form.value.get('sent')?.trim() ?? '';
      const typed = form.value.get('code') ?? '';
      const deps = getDeps();
      const now = timeOf(deps);
      const reply = (body: EnterCodeAnswer): Response => {
        if (byScript(request)) return answer(body);
        if (body.status === 'signed_in') return goTo(page);
        const query: Record<string, string> = { [SENT_PARAM]: id };
        if (body.status === 'wrong') query[WRONG_PARAM] = '1';
        return goTo(withQuery(page, query));
      };

      const code = isUuid(id) ? await readSentCode(deps.sql, id, now) : null;
      const limit = await deps.limiter.check(
        'email_code.verify',
        { ip: deps.clientIp(request.headers), account: code?.emailNormalized ?? null },
        now,
      );
      if (!limit.allowed) {
        return reply({ status: 'rate_limited', retryAfterSeconds: limit.retryAfterSeconds });
      }
      const result = code
        ? await redeemSignInCode(deps.sql, {
            id,
            isCode: (codeHash) => isSignInCode(deps.sealing, { id, codeHash }, typed),
            now,
          })
        : ({ status: 'ended' } as const);
      // Neither the address nor the code: how often a code fails is what we need to see.
      requestLogger(request.headers, deps.logger).info(
        {
          event: 'sign_in.email_code',
          outcome: result.status,
          ...(result.status === 'signed_in' ? { newAccount: result.newAccount } : {}),
        },
        'sign-in code tried',
      );
      if (result.status !== 'signed_in') return reply(result);
      const { setCookie } = await startSession(
        request,
        { userId: result.userId, method: 'email_code' },
        deps.sessions,
      );
      return withCookie(reply({ status: 'signed_in' }), setCookie);
    },
  };
}

/** What a page gives the form: where it stands, and what its address says has happened. */
export interface EmailSignInStart {
  /** The page's own address, which gets the person back. */
  page: string;
  /** What the bot check needs; null while there are no keys for it. */
  botCheck: BotCheckWidget | null;
  /** The code that the address names, and whether it can still be typed. */
  sent: { id: string; live: boolean } | null;
  /** The browser sent the form by itself: the address has to be sent again, or the code was wrong. */
  problem: 'again' | 'wrong' | null;
  /** For how long a code works. */
  minutes: number;
}

/** Reads where the form on `page` stands from the parameters of its address. */
export async function emailSignInStart(
  page: string,
  search: Readonly<Record<string, string | string[] | undefined>>,
  sql: () => postgres.Sql = webSql,
  now: Date = new Date(),
): Promise<EmailSignInStart> {
  const id = oneParam(search[SENT_PARAM]);
  const code = id && isUuid(id) ? await readSentCode(sql(), id, now) : null;
  const sent = id && code ? { id, live: code.live } : null;
  let problem: EmailSignInStart['problem'] = null;
  if (id === SENT_AGAIN) problem = 'again';
  else if (sent?.live && oneParam(search[WRONG_PARAM])) problem = 'wrong';
  const minutes = SIGN_IN_CODE_SECONDS / 60;
  return { page, botCheck: botCheckWidget(), sent, problem, minutes };
}
