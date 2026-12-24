import type { SessionStore } from '@sp/db';
import type postgres from 'postgres';

import { webSessionStore, webSql } from './db';
import { webLogger } from './log';
import { currentSession, type HeaderSource } from './session';

/** The signed-in creator, as the sign-up steps and the dashboard need them. */
export interface CurrentCreator {
  userId: string;
  creatorId: string;
  handle: string;
  /** Their primary code; null until they have proved a channel (plan 9.1). */
  code: string | null;
  /** The versions of the Creator Terms they have agreed to, the first one first (T52). */
  agreedTerms: string[];
}

/** A creator who has finished signing up, and so has a dashboard: with a code, and the terms. */
export type DashboardCreator = CurrentCreator & { code: string };

export const hasDashboard = (creator: CurrentCreator): creator is DashboardCreator =>
  creator.code !== null && creator.agreedTerms.length > 0;

/**
 * The creator a request is signed in as, or null for a visitor, a buyer or a closed account. A
 * database that cannot answer is an error here, unlike `currentViewer`: a page about the creator
 * has nothing to show without it.
 */
export async function currentCreator(
  headers: HeaderSource,
  deps: { sql?: postgres.Sql; sessions?: SessionStore } = {},
): Promise<CurrentCreator | null> {
  const session = await currentSession(headers, deps.sessions ?? webSessionStore());
  if (!session) return null;
  const sql = deps.sql ?? webSql();
  const [row] = await sql<
    { id: string; handle: string; code: string | null; agreed_terms: string[] }[]
  >`
    SELECT c.id, c.handle, cc.code,
           ARRAY(SELECT t.version FROM terms_acceptances t
                 WHERE t.user_id = c.user_id AND t.document = 'creator'
                 ORDER BY t.accepted_at, t.id) AS agreed_terms
    FROM creators c LEFT JOIN creator_codes cc ON cc.creator_id = c.id AND cc.is_primary
    WHERE c.user_id = ${session.userId} AND c.status <> 'closed'
  `;
  if (!row) return null;
  return {
    userId: session.userId,
    creatorId: row.id,
    handle: row.handle,
    code: row.code,
    agreedTerms: row.agreed_terms,
  };
}

/**
 * The code of the creator who is reading, for a page that anyone can open. Null for everyone else,
 * for a creator whose code does not work yet (they have not agreed to the terms), and when the
 * database cannot answer: the page is the same without it.
 */
export async function readersCode(
  headers: HeaderSource,
  deps: { sql?: postgres.Sql; sessions?: SessionStore } = {},
): Promise<DashboardCreator | null> {
  try {
    const creator = await currentCreator(headers, deps);
    return creator && hasDashboard(creator) ? creator : null;
  } catch (error) {
    webLogger().error({ err: error }, 'creator unreadable; showing the page as to a visitor');
    return null;
  }
}
