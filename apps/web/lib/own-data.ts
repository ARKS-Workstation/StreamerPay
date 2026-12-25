import { closeAccount, exportCreator, type ClosingScope, type SessionStore } from '@sp/db';
import { JOIN_PATH, loadKeyrings, type Keyring, type Logger } from '@sp/domain';
import type postgres from 'postgres';
import { z } from 'zod';

import { currentCreator } from './creator';
import { webSessionStore, webSql } from './db';
import { errorResponse, readJsonBody } from './http';
import { requestLogger } from './log';
import { GOODBYE_PATH } from './paths';
import { currentSession, endSession, withCookie } from './session';

/** What a streamer does with their own data in Settings (plan 9.4): takes it along, and leaves. */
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

/**
 * GET: the signed-in streamer's data as a JSON file (`exportCreator`; policy 22.2). A plain link
 * leads here, so whoever is no longer signed in is sent to sign in.
 */
export function exportDataRoute(getDeps: () => OwnDataDeps = webDeps) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions, sealing, clock = () => new Date() } = getDeps();
    const session = await currentSession(request.headers, sessions);
    const now = clock();
    const data = session && (await exportCreator(sql, sealing(), { userId: session.userId, now }));
    const headers = { 'Cache-Control': 'no-store' };
    if (!data) {
      return new Response(null, { status: 303, headers: { ...headers, Location: JOIN_PATH } });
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
}

const wanted = z.object({ close: z.enum(['account', 'creator']) });

/** Where somebody goes whose account was closed: the page that says so. */
export interface Closed {
  next: string;
}

/** The page that says what was closed. */
export const goodbyePath = (closed: ClosingScope): string =>
  closed === 'creator' ? `${GOODBYE_PATH}?closed=creator` : GOODBYE_PATH;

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
