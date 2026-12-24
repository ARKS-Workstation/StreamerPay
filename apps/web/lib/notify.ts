import {
  addNotifySignup,
  confirmNotifySignup,
  notifyLink,
  type NotifyLink,
  type NotifyUncounted,
  type RateLimiter,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  gamePath,
  hashIp,
  isEmailSyntaxOk,
  loadKeyrings,
  newNotifyTokenHash,
  normalizeEmail,
  NOTIFY_CONFIRM_PATH,
  notifyTokenHash,
  readGameSlug,
  REQUEST_ID_HEADER,
  uuidv7,
  type Keyring,
  type Logger,
} from '@sp/domain';
import { isDisposableEmail } from '@sp/domain/disposable';
import { verifyTurnstile, type TurnstileResult } from '@sp/integrations';
import type postgres from 'postgres';

import {
  NOTIFY_ACTION,
  NOTIFY_AGAIN,
  NOTIFY_CONSENTS,
  NOTIFY_FIELD_ID,
  NOTIFY_PARAM,
  type NotifyAnswer,
} from '../storefront/notify-me';
import { turnstileSettings } from './bot-check';
import { requestClientIp } from './client-ip';
import { currentCode } from './creator-code';
import { webRateLimiter, webSql } from './db';
import { webPublicOrigin } from './env';
import { readFormBody } from './http';
import { requestLogger } from './log';
import { webMessageQueue } from './message-queue';
import { tokenQuery } from './unsubscribe';

/**
 * Notify-me sign-ups (plan 9.5, T36, T57). The form asks for a sign-up and the link in its email
 * confirms it. The form's answer is the same for an address that is on the list, one that is not
 * and one that cannot get mail, and so is the work behind it, so nobody can ask it about somebody
 * else. The credit goes to the code the browser carries.
 */
export interface NotifyDeps {
  sql: postgres.Sql;
  queue: () => Promise<TransactionalQueue>;
  limiter: RateLimiter;
  /** The keys the confirmation links are made with, which the worker has too. */
  sealing: Keyring;
  /** The IP-hash key (plan 10.6). */
  ipHash: Keyring;
  clientIp: (headers: Headers) => string | null;
  checkBot: (token: string | null, ip: string | null) => Promise<TurnstileResult>;
  clock?: () => Date;
  logger?: Logger;
}

/** Where the confirmation page's button posts. */
export const NOTIFY_CONFIRM_PRESS_PATH = `${NOTIFY_CONFIRM_PATH}/press`;

let keyrings: ReturnType<typeof loadKeyrings> | undefined;

const webDeps = (): NotifyDeps => {
  keyrings ??= loadKeyrings();
  return {
    sql: webSql(),
    queue: webMessageQueue,
    limiter: webRateLimiter(),
    sealing: keyrings.sealing,
    ipHash: keyrings.ipHash,
    clientIp: requestClientIp,
    checkBot: async (token, ip) => {
      const { TURNSTILE_SECRET_KEY: secret, TURNSTILE_ORIGIN: origin } = turnstileSettings();
      if (!secret) return { success: false, reason: 'misconfigured' };
      return verifyTurnstile(token, {
        secret,
        remoteIp: ip,
        expectedAction: NOTIFY_ACTION,
        expectedHostname: new URL(webPublicOrigin()).hostname,
        ...(origin ? { origin } : {}),
      });
    },
  };
};

const answer = (body: NotifyAnswer): Response =>
  Response.json(body, {
    status: body.status === 'rate_limited' ? 429 : 200,
    headers: {
      'Cache-Control': 'no-store',
      ...(body.status === 'rate_limited' ? { 'Retry-After': String(body.retryAfterSeconds) } : {}),
    },
  });

const goTo = (path: string): Response =>
  new Response(null, { status: 303, headers: { Location: path, 'Cache-Control': 'no-store' } });

/** Whether our own script sent the form, rather than the browser by itself. */
const byScript = (request: Request) =>
  (request.headers.get('accept') ?? '').includes('application/json');

/** The notify-me route handlers, for `app/notify`. */
export function notifyRoutes(getDeps: () => NotifyDeps = webDeps) {
  const timeOf = (deps: NotifyDeps) => (deps.clock ?? (() => new Date()))();

  return {
    /** POST `game`, `email`, `consent` and the bot check's `token`: a sign-up from a game's page. */
    signUp: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 4096);
      if (!form.ok) return form.response;
      const field = (name: string) => form.value.get(name)?.trim() ?? '';
      const gameSlug = readGameSlug(field('game'));
      // Sent before the page's script was running, or without one: there is no bot check in it, so
      // it cannot be taken. The page says so and asks again.
      if (!byScript(request)) {
        return goTo(
          gameSlug
            ? `${gamePath(gameSlug)}?${NOTIFY_PARAM}=${NOTIFY_AGAIN}#${NOTIFY_FIELD_ID}`
            : '/',
        );
      }

      const deps = getDeps();
      const now = timeOf(deps);
      const log = requestLogger(request.headers, deps.logger);
      const ip = deps.clientIp(request.headers);
      const overLimit = async (route: 'notify_me' | 'notify_me.day'): Promise<Response | null> => {
        const result = await deps.limiter.check(route, { ip }, now);
        return result.allowed
          ? null
          : answer({ status: 'rate_limited', retryAfterSeconds: result.retryAfterSeconds });
      };

      const tooFast = await overLimit('notify_me');
      if (tooFast) return tooFast;
      const email = field('email');
      if (!isEmailSyntaxOk(email)) return answer({ status: 'bad_email' });
      const consentVersion = Number(field('consent'));
      if (!gameSlug || !NOTIFY_CONSENTS[consentVersion]) return answer({ status: 'stale' });

      const check = await deps.checkBot(field('token'), ip);
      if (!check.success) {
        const ours = check.reason === 'unavailable' || check.reason === 'misconfigured';
        log[ours ? 'error' : 'info'](
          { event: 'notify.bot_check', reason: check.reason },
          'notify-me sign-up not taken',
        );
        return answer({ status: ours ? 'unavailable' : 'bot_check' });
      }
      const tooMany = await overLimit('notify_me.day');
      if (tooMany) return tooMany;

      // Somebody's inbox has had enough of these today: no more, and no word about it.
      const account = normalizeEmail(email);
      if (!(await deps.limiter.check('notify_me.address', { ip, account }, now)).allowed) {
        log.info({ event: 'notify.address_limit' }, 'no more confirmation emails to one address');
        return answer({ status: 'sent' });
      }

      let uncounted: NotifyUncounted | null = null;
      if (isDisposableEmail(email)) uncounted = 'disposable';
      else if (!(await deps.limiter.check('notify_me.counted', { ip }, now)).allowed) {
        uncounted = 'ip_burst';
      }
      const id = uuidv7();
      const outcome = await addNotifySignup(deps.sql, await deps.queue(), {
        id,
        gameSlug,
        email,
        codeId: (await currentCode(request.headers, deps.sql))?.id ?? null,
        confirmTokenHash: newNotifyTokenHash(deps.sealing, id),
        uncounted,
        consentVersion,
        ip: ip === null ? null : hashIp(deps.ipHash, ip),
        requestId: acceptRequestId(request.headers.get(REQUEST_ID_HEADER)),
        now,
      });
      return answer({ status: outcome === 'added' ? 'sent' : 'stale' });
    },

    /**
     * POST `t` from the confirmation page's button. The page then says where the link stands, and
     * explains one that is not ours.
     */
    confirm: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 2048);
      if (!form.ok) return form.response;
      const token = form.value.get('t');
      const hash = notifyTokenHash(token);
      if (!hash) return goTo(NOTIFY_CONFIRM_PATH);
      const deps = getDeps();
      await confirmNotifySignup(deps.sql, hash, timeOf(deps));
      return goTo(`${NOTIFY_CONFIRM_PATH}${tokenQuery(token)}`);
    },
  };
}

/** Where a confirmation link stands, for its page; null for one that is not ours. */
export async function confirmationOf(
  token: string | null,
  sql: () => postgres.Sql = webSql,
  now: Date = new Date(),
): Promise<NotifyLink | null> {
  const hash = notifyTokenHash(token);
  return hash ? notifyLink(sql(), hash, now) : null;
}
