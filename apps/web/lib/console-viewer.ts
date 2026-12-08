import { founderPasskeys, liveFounder, type Founder, type SessionStore } from '@sp/db';
import type { Session } from '@sp/db';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type postgres from 'postgres';

import { webSessionStore, webSql } from './db';
import { currentSession, type HeaderSource } from './session';

/** The founder a console page renders for (plan 3.4 Auth, 3.9). */
export interface ConsoleViewer {
  founder: Founder;
  session: Session;
  /** Passkeys that are not revoked: under two, the console asks for another. */
  passkeys: number;
}

export const CONSOLE_SIGN_IN = '/console/sign-in';

/**
 * The founder for a request: a passkey session whose account is still a live founder, as the
 * console's API routes require (`consoleFounder`); null otherwise.
 */
export async function consoleViewer(
  source: HeaderSource,
  deps: { sql?: postgres.Sql; sessions?: SessionStore } = {},
): Promise<ConsoleViewer | null> {
  const session = await currentSession(source, deps.sessions ?? webSessionStore());
  if (!session || session.method !== 'passkey') return null;
  const sql = deps.sql ?? webSql();
  const founder = await liveFounder(sql, session.userId);
  if (!founder) return null;
  return { founder, session, passkeys: (await founderPasskeys(sql, founder.userId)).length };
}

/**
 * For a console page or layout: the signed-in founder, or a redirect to sign in. Every page that
 * shows data calls it itself, since a layout does not run again on client navigation.
 */
export async function requireConsoleViewer(): Promise<ConsoleViewer> {
  const viewer = await consoleViewer(await headers());
  if (!viewer) redirect(CONSOLE_SIGN_IN);
  return viewer;
}
