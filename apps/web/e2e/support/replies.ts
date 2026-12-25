import { randomUUID } from 'node:crypto';

import {
  finishDraft,
  openQueueItem,
  sealReplyWords,
  type DraftWords,
  type QueueEvidence,
  type ReplyDraftOutcome,
} from '@sp/db';
import { parseKeyring, type ReplyClassification } from '@sp/domain';

import { e2eState, withAdmin } from './db';
import { JOIN_LEADS } from './state';

/** A reply of a lead's to E1, as it is stored and as Claude sorted it. */
export interface StoredReplyFixture {
  subject: string;
  text: string;
  classification: ReplyClassification;
  /** An address we do not know, in place of the lead's. */
  stranger?: string;
  /** Another lead's than that of `storeLeadReply`. */
  lead?: { id: string; email: string };
  /** When it reached us, in UTC. */
  at?: Date;
}

/** The server's own key, for what it has to open. */
export const sealing = () =>
  parseKeyring(e2eState().sealingKeys, { min: 32, max: 32 }, 'SEALING_KEYS');

/**
 * Stores a reply, of the lead who writes back unless it says whose, sealed with the server's own
 * key, and returns its ID. The row goes in by itself: no job runs, and nothing changes for the lead
 * until a founder decides.
 */
export function storeLeadReply({
  subject,
  text,
  classification,
  stranger,
  lead = { id: e2eState().joinLinks.writer.leadId, email: JOIN_LEADS.writer },
  at = new Date('2026-11-02T08:14:00Z'),
}: StoredReplyFixture): Promise<string> {
  const keyring = sealing();
  const id = randomUUID();
  const words = { subject, text, whole: false, attachments: 0, quotedFor: [lead.email] };
  const sealed = sealReplyWords(keyring, id, words);
  return withAdmin(async (sql) => {
    await sql`
      INSERT INTO inbound_replies (id, sender, sender_check, lead_id, provider_message_id,
                                   body_encrypted, body_key_version, received_at, model,
                                   classification)
      VALUES (${id}, ${stranger ?? lead.email}, 'pass', ${stranger ? null : lead.id},
              ${`e2e:${id}`}, ${sealed.ciphertext}, ${sealed.keyVersion}, ${at}, 'claude-e2e',
              ${sql.json({ ...classification })})
    `;
    return id;
  });
}

/** Asks for a draft of an answer to a stored reply, as the worker does with a question. */
export const askDraft = (replyId: string): Promise<void> =>
  withAdmin(async (sql) => {
    await sql`INSERT INTO reply_drafts (reply_id, asked_at) VALUES (${replyId}, now())`;
  });

/** Ends a draft that was asked for, as the worker's job does with what Claude wrote. */
export const endDraft = (
  replyId: string,
  outcome: Exclude<ReplyDraftOutcome, 'waiting'>,
  words: Partial<DraftWords> = {},
): Promise<void> =>
  withAdmin(async (sql) => {
    const [used] = await sql<{ id: string }[]>`
      SELECT id FROM answer_bank WHERE question = 'How much do I earn?' ORDER BY id LIMIT 1
    `;
    await finishDraft(
      sql,
      sealing(),
      replyId,
      {
        outcome,
        model: 'claude-e2e',
        words: { text: '', missing: '', doubt: null, problems: [], ...words },
        answerIds: outcome === 'drafted' && used ? [used.id] : [],
      },
      new Date(),
    );
  });

/** Puts a stored reply before the founders, as the worker does. */
export async function openReplyItem(
  replyId: string,
  evidence: QueueEvidence['reply'],
  now: Date,
): Promise<string> {
  const { id } = await withAdmin((sql) =>
    openQueueItem(sql, { kind: 'reply', subject: `inbound_reply:${replyId}`, evidence, now }),
  );
  return id;
}
