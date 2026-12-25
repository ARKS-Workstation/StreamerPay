import {
  closeAccount,
  exportBuyer,
  exportCreator,
  type ClosingScope,
  type SessionStore,
} from '@sp/db';
import { ACCOUNT_PATH, loadKeyrings, type Keyring, type Logger } from '@sp/domain';
import type postgres from 'postgres';
import { z } from 'zod';

import { creatorBehind, currentCreator, hasDashboard, streamerSignIn } from './creator';
import { webSessionStore, webSql } from './db';
import { errorResponse, readJsonBody } from './http';
import { requestLogger } from './log';
import { GOODBYE_PATH } from './paths';
import { currentSession, endSession, withCookie } from './session';

/**
 * What somebody does with their own data: takes it along, and leaves. A streamer does it in Settings
 * (plan 9.4), and whoever bought a game on their account's page (14.1).
 */
export interface OwnDataDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  /** What replies and answers are sealed with. */
  sealing: () => Keyring;
  clock?: () => Date;
  logger?: Logger;
}

let sealing: Keyring | undefined;

const webDeps = (): OwnDataDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  sealing: () => (sealing ??= loadKeyrings().sealing),
});

type Read<Found> = (request: Request, deps: OwnDataDeps) => Promise<Found>;

/**
 * GET: the data of whoever is signed in, as a JSON file. A plain link leads here, so whoever may not
 * have it is sent to sign in.
 */
const exportRoute =
  (kind: {
    /** Whose data it is; null for whoever may not have any here. */
    whose: Read<{ userId: string } | null>;
    /** Null when there is none of this kind. */
    read: (
      sql: postgres.Sql,
      sealing: Keyring,
      who: { userId: string; now: Date },
    ) => Promise<object | null>;
    signIn: Read<string>;
  }) =>
  (getDeps: () => OwnDataDeps = webDeps) =>
  async (request: Request): Promise<Response> => {
    const deps = getDeps();
    const { sql, sealing, clock = () => new Date() } = deps;
    const who = await kind.whose(request, deps);
    const now = clock();
    const data = who && (await kind.read(sql, sealing(), { userId: who.userId, now }));
    const headers = { 'Cache-Control': 'no-store' };
    if (!data) {
      const Location = await kind.signIn(request, deps);
      return new Response(null, { status: 303, headers: { ...headers, Location } });
    }
    const name = `streamerpay-data-${now.toISOString().slice(0, 10)}.json`;
    return new Response(`${JSON.stringify({ exportedAt: now, ...data }, null, 2)}\n`, {
      headers: {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${name}"`,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  };

/** A streamer's data (`exportCreator`; policy 22.2), for who signed in as streamers do. */
export const exportDataRoute = exportRoute({
  whose: ({ headers }, { sql, sessions }) => currentCreator(headers, { sql, sessions }),
  read: exportCreator,
  signIn: ({ headers }, { sql, sessions }) => streamerSignIn(headers, { sql, sessions }),
});

/** The data of anybody who has an account (`exportBuyer`; policy 22.2, Buyer Terms 4.8). */
export const exportAccountRoute = exportRoute({
  whose: ({ headers }, { sessions }) => currentSession(headers, sessions),
  read: exportBuyer,
  signIn: () => Promise.resolve(ACCOUNT_PATH),
});

const wanted = z.object({ close: z.enum(['account', 'creator']) });

/** Where somebody goes whose account was closed: the page that says so. */
export interface Closed {
  next: string;
}

/** The page that says what was closed: a streamer's side alone, all of it, or the account of a buyer. */
export const goodbyePath = (closed: ClosingScope | 'buyer'): string =>
  closed === 'account' ? GOODBYE_PATH : `${GOODBYE_PATH}?closed=${closed}`;

/**
 * POST `{ close: 'account' | 'creator' }`: closes the signed-in streamer's account, or the
 * streamer's side of it alone (`closeAccount`), and signs them out. The dialog in Settings has
 * asked them already.
 */
export function closeAccountRoute(getDeps: () => OwnDataDeps = webDeps) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions, clock = () => new Date(), logger } = getDeps();
    const creator = await currentCreator(request.headers, { sql, sessions });
    if (!creator) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const body = await readJsonBody(request, 1024);
    if (!body.ok) return body.response;
    const parsed = wanted.safeParse(body.value);
    if (!parsed.success) {
      return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
    }
    const { userId } = creator;
    const closed = await closeAccount(sql, { userId, scope: parsed.data.close, now: clock() });
    if (closed === 'founder') {
      return errorResponse(
        request,
        409,
        'founder',
        'The console opens with this account, so only its creator side can be closed here.',
      );
    }
    requestLogger(request.headers, logger).info(
      { event: 'account.closed', outcome: closed },
      'account closed by its owner',
    );
    const answer: Closed = { next: goodbyePath(closed) };
    return withCookie(Response.json(answer), await endSession(request, sessions));
  };
}

/**
 * POST: deletes the account of whoever is signed in (`closeAccount`), and signs them out. The dialog
 * on their account's page has asked them already. A streamer who has a dashboard does it there, where
 * they read what becomes of their code and their money: also one who came with the code of an email,
 * which opens no dashboard and so ends none.
 */
export function deleteAccountRoute(getDeps: () => OwnDataDeps = webDeps) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions, clock = () => new Date(), logger } = getDeps();
    const session = await currentSession(request.headers, sessions);
    if (!session) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const creator = await creatorBehind(request.headers, { sql, sessions });
    if (creator && hasDashboard(creator)) {
      return errorResponse(
        request,
        409,
        'creator',
        'You have a creator account too. Delete your account in your dashboard’s Settings.',
      );
    }
    const { userId } = session;
    const closed = await closeAccount(sql, { userId, scope: 'account', now: clock() });
    if (closed === 'founder') {
      return errorResponse(
        request,
        409,
        'founder',
        'The console opens with this account, so it can’t be deleted.',
      );
    }
    requestLogger(request.headers, logger).info(
      { event: 'account.closed', outcome: 'buyer' },
      'account closed by its owner',
    );
    const answer: Closed = { next: goodbyePath('buyer') };
    return withCookie(Response.json(answer), await endSession(request, sessions));
  };
}
