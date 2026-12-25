import {
  closeAccount,
  exportBuyer,
  exportCreator,
  type ClosingScope,
  type SessionStore,
} from '@sp/db';
import { ACCOUNT_PATH, JOIN_PATH, loadKeyrings, type Keyring, type Logger } from '@sp/domain';
import type postgres from 'postgres';
import { z } from 'zod';

import { currentCreator, hasDashboard } from './creator';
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

/** What reads somebody's data, or null when there is none of that kind. */
type Export = (
  sql: postgres.Sql,
  sealing: Keyring,
  who: { userId: string; now: Date },
) => Promise<object | null>;

/**
 * GET: the data of whoever is signed in, as a JSON file. A plain link leads here, so whoever is no
 * longer signed in is sent to sign in.
 */
const exportRoute =
  (read: Export, signIn: string) =>
  (getDeps: () => OwnDataDeps = webDeps) =>
  async (request: Request): Promise<Response> => {
    const { sql, sessions, sealing, clock = () => new Date() } = getDeps();
    const session = await currentSession(request.headers, sessions);
    const now = clock();
    const data = session && (await read(sql, sealing(), { userId: session.userId, now }));
    const headers = { 'Cache-Control': 'no-store' };
    if (!data) {
      return new Response(null, { status: 303, headers: { ...headers, Location: signIn } });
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

/** A streamer's data (`exportCreator`; policy 22.2). */
export const exportDataRoute = exportRoute(exportCreator, JOIN_PATH);

/** The data of anybody who has an account (`exportBuyer`; policy 22.2, Buyer Terms 4.8). */
export const exportAccountRoute = exportRoute(exportBuyer, ACCOUNT_PATH);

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
 * they read what becomes of their code and their money.
 */
export function deleteAccountRoute(getDeps: () => OwnDataDeps = webDeps) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions, clock = () => new Date(), logger } = getDeps();
    const session = await currentSession(request.headers, sessions);
    if (!session) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const creator = await currentCreator(request.headers, { sql, sessions });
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
