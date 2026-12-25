import { saveSeenMoney, type SessionStore } from '@sp/db';
import type postgres from 'postgres';
import { z } from 'zod';

import { currentCreator } from './creator';
import { webSessionStore, webSql } from './db';
import { errorResponse, readJsonBody } from './http';

/** Cents as text, because a number in JSON is no whole number for certain. Null: it was not shown. */
const cents = z
  .string()
  .regex(/^\d{1,15}$/)
  .transform(BigInt)
  .nullable()
  .default(null);
const percent = z.int().min(0).max(999_999_999);

const seen = z.strictObject({
  clearedCents: cents,
  pendingCents: cents,
  reservedCents: cents,
  bar: z.strictObject({ cleared: percent, total: percent }).nullable().default(null),
});

/**
 * Notes what the creator who is signed in saw of their money, for a figure that has risen by the next
 * time to count up from (design 6.2; Cookie Notice 4.2). It decides nothing else.
 */
export function moneySeenRoute(
  getDeps: () => { sql: postgres.Sql; sessions: SessionStore } = () => ({
    sql: webSql(),
    sessions: webSessionStore(),
  }),
) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions } = getDeps();
    const creator = await currentCreator(request.headers, { sql, sessions });
    if (!creator) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const body = await readJsonBody(request, 1024);
    if (!body.ok) return body.response;
    const parsed = seen.safeParse(body.value);
    if (!parsed.success) {
      return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
    }
    await saveSeenMoney(sql, creator.creatorId, parsed.data);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  };
}
