import type { SessionStore } from '@sp/db';
import type postgres from 'postgres';

import { webSessionStore, webSql } from './db';
import { webLogger } from './log';
import { currentSession, type HeaderSource } from './session';

/** Who is looking at a page, as the layouts need it (design 7.3). */
export interface Viewer {
  /** Any session: the footer's theme select is for visitors who are not signed in. */
  signedIn: boolean;
  /** A creator's session: the header says "Dashboard" instead of "For streamers". */
  creator: boolean;
}

export const SIGNED_OUT: Viewer = { signedIn: false, creator: false };

/**
 * The viewer for a request. A database that cannot answer makes the page render as for a visitor
 * who is signed out: the layout never fails a page over its header.
 */
export async function currentViewer(
  headers: HeaderSource,
  deps: { sql?: postgres.Sql; sessions?: SessionStore } = {},
): Promise<Viewer> {
  try {
    const session = await currentSession(headers, deps.sessions ?? webSessionStore());
    if (!session) return SIGNED_OUT;
    const sql = deps.sql ?? webSql();
    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM creators WHERE user_id = ${session.userId} AND status <> 'closed'
    `;
    return { signedIn: true, creator: Boolean(row) };
  } catch (error) {
    webLogger().error({ err: error }, 'viewer unreadable; rendering as signed out');
    return SIGNED_OUT;
  }
}
