import { isUuid } from '@sp/domain';
import type postgres from 'postgres';

import { AccountChangeError, changeAccount, type AccountChange } from './account-change';

/**
 * What founders write down about a streamer for each other (plan 14.2; policy 7.1). A note goes with
 * the account, or when a founder deletes it. The log says that there was one, never what it said.
 */

type NoteChange = Omit<AccountChange, 'requestId'>;

export interface CreatorNote {
  id: string;
  body: string;
  /** Who wrote it, while they are a founder. */
  writtenBy: string | null;
  writtenAt: Date;
}

/** The notes about somebody, the newest first. */
export async function creatorNotes(
  sql: postgres.Sql,
  creatorId: string,
  limit = 100,
): Promise<CreatorNote[]> {
  const rows = await sql<CreatorNote[]>`
    SELECT n.id, n.body, u.email AS "writtenBy", n.written_at AS "writtenAt"
    FROM creator_notes n LEFT JOIN users u ON u.id = n.written_by AND u.deleted_at IS NULL
    WHERE n.creator_id = ${creatorId} ORDER BY n.written_at DESC, n.id DESC LIMIT ${limit}
  `;
  return rows.map((row) => ({ ...row }));
}

/** Writes a note about an account that is open. */
export function addCreatorNote(
  sql: postgres.Sql,
  change: NoteChange & { body: string },
): Promise<string> {
  const { creatorId, founderId, body, now } = change;
  return changeAccount(sql, change, 'creator.note_add', async (tx, status) => {
    if (status === 'closed') throw new AccountChangeError('closed');
    const [note] = await tx<{ id: string }[]>`
      INSERT INTO creator_notes (creator_id, body, written_by, written_at)
      VALUES (${creatorId}, ${body}, ${founderId}, ${now}) RETURNING id
    `;
    if (!note) throw new Error('the note was not written');
    return { before: null, after: { note: note.id }, result: note.id };
  });
}

/** Deletes a note. One that is gone already stays gone. */
export function deleteCreatorNote(
  sql: postgres.Sql,
  change: NoteChange & { noteId: string },
): Promise<void> {
  const { creatorId, noteId } = change;
  return changeAccount(sql, change, 'creator.note_delete', async (tx) => {
    const gone = isUuid(noteId)
      ? await tx`DELETE FROM creator_notes WHERE id = ${noteId} AND creator_id = ${creatorId}`
      : { count: 0 };
    return {
      before: { note: noteId },
      after: null,
      result: undefined,
      unchanged: gone.count === 0,
    };
  });
}
