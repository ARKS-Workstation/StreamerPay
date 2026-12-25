import {
  askEmailChange,
  confirmEmailChange,
  emailChangeLink,
  type EmailChangeLink,
  type RateLimiter,
  type SessionStore,
  type TransactionalQueue,
} from '@sp/db';
import {
  acceptRequestId,
  isEmailSyntaxOk,
  loadKeyrings,
  NEW_ADDRESS_PATH,
  readEmailChangeToken,
  REQUEST_ID_HEADER,
  type Keyring,
} from '@sp/domain';
import type postgres from 'postgres';
import { z } from 'zod';

import { requestClientIp } from './client-ip';
import { currentCreator } from './creator';
import { webRateLimiter, webSessionStore, webSql } from './db';
import { errorResponse, readFormBody, readJsonBody } from './http';
import { requestLogger } from './log';
import { webMessageQueue } from './message-queue';
import { currentSession, isFreshSignIn } from './session';
import { tooManyTries } from './too-many';
import { tokenQuery } from './unsubscribe';

/**
 * A creator's new address, when our emails no longer reach the old one (Creator Terms 26.6): the
 * dashboard's form sends a link to it, and the page behind the link has one button. Asking takes a
 * sign-in of a moment ago, since who has the address can sign in with it; the link takes one to the
 * same account, however old, so an address that was typed wrong gives nobody anything.
 */
export interface NewAddressDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  queue: () => Promise<TransactionalQueue>;
  limiter: RateLimiter;
  /** The key of the link's token, which the worker makes. */
  sealing: Keyring;
  clientIp: (headers: Headers) => string | null;
  clock?: () => Date;
}

/** Where the form posts, and where the button behind the link does. */
export const NEW_ADDRESS_ASK_PATH = `${NEW_ADDRESS_PATH}/ask`;
export const NEW_ADDRESS_CONFIRM_PATH = `${NEW_ADDRESS_PATH}/confirm`;

let sealing: Keyring | undefined;
const webSealing = (): Keyring => (sealing ??= loadKeyrings().sealing);

const webDeps = (): NewAddressDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  queue: webMessageQueue,
  limiter: webRateLimiter(),
  sealing: webSealing(),
  clientIp: requestClientIp,
});

const asked = z.object({ email: z.string().max(320) });

export function newAddressRoutes(getDeps: () => NewAddressDeps = webDeps) {
  const timeOf = (deps: NewAddressDeps) => (deps.clock ?? (() => new Date()))();
  return {
    /** POST `{ email }` from the form: sends the link there. */
    ask: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const now = timeOf(deps);
      const refuse = (status: number, code: string, message: string) =>
        errorResponse(request, status, code, message);
      const [creator, session] = await Promise.all([
        currentCreator(request.headers, deps),
        currentSession(request.headers, deps.sessions),
      ]);
      if (!creator || !session) {
        return refuse(401, 'signed_out', 'You’re signed out. Sign in again.');
      }
      const body = await readJsonBody(request, 1024);
      if (!body.ok) return body.response;
      const email = asked.safeParse(body.value).data?.email.trim() ?? '';
      if (!isEmailSyntaxOk(email)) {
        return refuse(400, 'bad_email', 'Check the address. It should look like you@example.com.');
      }
      if (!isFreshSignIn(session, now)) {
        return refuse(403, 'sign_in_again', 'It’s a while since you signed in. Sign in again.');
      }
      const limited = await deps.limiter.check(
        'email_change.ask',
        { ip: deps.clientIp(request.headers), account: creator.creatorId },
        now,
      );
      if (!limited.allowed) {
        return refuse(429, 'rate_limited', tooManyTries(limited.retryAfterSeconds));
      }
      const outcome = await askEmailChange(deps.sql, await deps.queue(), {
        creatorId: creator.creatorId,
        email,
        requestId: acceptRequestId(request.headers.get(REQUEST_ID_HEADER)),
        now,
      });
      if (outcome === 'same_address') {
        return refuse(409, outcome, 'That’s the address that doesn’t work. Give us another one.');
      }
      if (outcome === 'not_stopped') {
        return refuse(409, outcome, 'Our emails reach you again. There’s nothing to change.');
      }
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    },

    /** POST `t` from the page behind the link, which then says where the link stands. */
    confirm: async (request: Request): Promise<Response> => {
      const form = await readFormBody(request, 2048);
      if (!form.ok) return form.response;
      const token = form.value.get('t');
      const deps = getDeps();
      const messageId = readEmailChangeToken(deps.sealing, token);
      const creator = await currentCreator(request.headers, deps);
      if (messageId && creator) {
        const { creatorId } = creator;
        const now = timeOf(deps);
        const outcome = await confirmEmailChange(deps.sql, { messageId, creatorId, now });
        requestLogger(request.headers).info(
          { event: 'email_change.confirm', outcome },
          'link to a new address used',
        );
      }
      return new Response(null, {
        status: 303,
        headers: {
          Location: `${NEW_ADDRESS_PATH}${tokenQuery(token)}`,
          'Cache-Control': 'no-store',
        },
      });
    },
  };
}

/** Where a link to a new address stands for the creator who opened it; null if it is not ours. */
export async function newAddressLink(
  token: string | null,
  creatorId: string,
  now: Date = new Date(),
): Promise<EmailChangeLink | null> {
  const messageId = readEmailChangeToken(webSealing(), token);
  return messageId ? emailChangeLink(webSql(), { messageId, creatorId, now }) : null;
}
