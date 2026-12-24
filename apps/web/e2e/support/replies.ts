import { randomUUID } from 'node:crypto';

import { openQueueItem, sealReplyWords, type QueueEvidence } from '@sp/db';
import { parseKeyring, type ReplyClassification } from '@sp/domain';

import { e2eState, withAdmin } from './db';
import { JOIN_LEADS } from './state';

/** A reply of a lead's to E1, as it is stored and as Claude sorted it. */
export interface StoredReplyFixture {
  subject: string;
  text: string;
  classification: ReplyClassification;
}

/**
 * Stores a reply of the lead whose email is never pressed, sealed with the server's own key, and
 * returns its ID. The row goes in by itself: no job runs, and nothing changes for the lead.
 */
export function storeLeadReply({
  subject,
  text,
  classification,
}: StoredReplyFixture): Promise<string> {
  const { sealingKeys, joinLinks } = e2eState();
  const keyring = parseKeyring(sealingKeys, { min: 32, max: 32 }, 'SEALING_KEYS');
  const id = randomUUID();
  const words = { subject, text, whole: false, attachments: 0, quotedFor: [JOIN_LEADS.scanner] };
  const sealed = sealReplyWords(keyring, id, words);
  return withAdmin(async (sql) => {
    await sql`
      INSERT INTO inbound_replies (id, sender, sender_check, lead_id, provider_message_id,
                                   body_encrypted, body_key_version, received_at, model,
                                   classification)
      VALUES (${id}, ${JOIN_LEADS.scanner}, 'pass', ${joinLinks.scanner.leadId}, ${`e2e:${id}`},
              ${sealed.ciphertext}, ${sealed.keyVersion}, '2026-11-02T08:14:00Z', 'claude-e2e',
              ${sql.json({ ...classification })})
    `;
    return id;
  });
}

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
