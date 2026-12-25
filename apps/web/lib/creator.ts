import type { SessionStore } from '@sp/db';
import { JOIN_PATH } from '@sp/domain';
import type postgres from 'postgres';

import { webSessionStore, webSql } from './db';
import { JOIN_BY_CODE_PATH } from './join';
import { webLogger } from './log';
import { currentSession, isStreamerSignIn, type HeaderSource } from './session';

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

interface CreatorDeps {
  sql?: postgres.Sql;
  sessions?: SessionStore;
}

/** A streamer's account that a request is signed in to, and how. */
export interface OpenCreator {
  creator: CurrentCreator;
  /** With Twitch or Google. The code of an email opens the same account, but only its games. */
  asStreamer: boolean;
}

/**
 * Whose streamer's account a request is signed in to, or null for a visitor, a buyer or a closed
 * account. A database that cannot answer is an error here, unlike `currentViewer`: a page about the
 * creator has nothing to show without it.
 */
export async function openCreator(
  headers: HeaderSource,
  deps: CreatorDeps = {},
): Promise<OpenCreator | null> {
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
  const creator = {
    userId: session.userId,
    creatorId: row.id,
    handle: row.handle,
    code: row.code,
    agreedTerms: row.agreed_terms,
  };
  return { creator, asStreamer: isStreamerSignIn(session) };
}

/**
 * The creator who signed in to a request with Twitch or Google, for all that is theirs: the
 * dashboard, whatever it changes, and the steps of signing up. Null also for somebody who came into
 * a streamer's account with the code of an email. More people than its owner may read a mailbox, and
 * six digits can be guessed, so a code opens the games and nothing else (Creator Terms 4.1, Privacy
 * Policy 21.1).
 */
export async function currentCreator(
  headers: HeaderSource,
  deps: CreatorDeps = {},
): Promise<CurrentCreator | null> {
  const open = await openCreator(headers, deps);
  return open?.asStreamer ? open.creator : null;
}

/**
 * The creator whose account a request is signed in to, however they signed in. It is for what only
 * asks who is there: whose own visit or code this is, and whether an account has a streamer's side.
 * Whatever shows or changes something of theirs asks `currentCreator`.
 */
export const creatorBehind = async (
  headers: HeaderSource,
  deps: CreatorDeps = {},
): Promise<CurrentCreator | null> => (await openCreator(headers, deps))?.creator ?? null;

/** Where whoever `currentCreator` does not know signs in. A streamer who came by code reads why. */
export const streamerSignIn = async (
  headers: HeaderSource,
  deps: CreatorDeps = {},
): Promise<string> => ((await openCreator(headers, deps)) ? JOIN_BY_CODE_PATH : JOIN_PATH);

/**
 * The code of the creator who is reading, for a page that anyone can open. Null for everyone else,
 * for a creator whose code does not work yet (they have not agreed to the terms), and when the
 * database cannot answer: the page is the same without it.
 */
export async function readersCode(
  headers: HeaderSource,
  deps: CreatorDeps = {},
): Promise<DashboardCreator | null> {
  try {
    const creator = await creatorBehind(headers, deps);
    return creator && hasDashboard(creator) ? creator : null;
  } catch (error) {
    webLogger().error({ err: error }, 'creator unreadable; showing the page as to a visitor');
    return null;
  }
}
