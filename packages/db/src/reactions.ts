import { terms } from '@sp/config';
import {
  MESSAGE_KINDS,
  normalizeEmail,
  STORED_MESSAGE_KIND,
  type MessageKind,
  type PreferenceCategory,
  type StoredMessageKind,
} from '@sp/domain';
import type postgres from 'postgres';

import type { MESSAGE_REACTIONS } from './schema/messages';

/**
 * What people do after an email that was written from a variant (plan 11.6, P25, T34): they write to
 * us or sign in, the fast signals that a variant is measured by, or they unsubscribe or pause our
 * emails, which counts against it. Whatever sees one of these writes it down, in the transaction
 * that does what they asked (migration 0068). A complaint names its email itself (`email_harm`).
 */

export type Reaction = (typeof MESSAGE_REACTIONS)[number];

/** Somebody, by all that the caller knows of them. */
export interface Reactor {
  creatorId?: string | null;
  leadId?: string | null;
  email?: string;
}

/** Kinds of mail as `messages` records them. */
const storedKinds = (which: (kind: MessageKind) => boolean): StoredMessageKind[] => {
  const kinds = (Object.keys(MESSAGE_KINDS) as MessageKind[]).filter(which);
  return [...new Set(kinds.flatMap((kind) => STORED_MESSAGE_KIND[kind] ?? []))];
};

/** What one switch of the preferences page turns off. */
export const kindsUnder = (category: PreferenceCategory): StoredMessageKind[] =>
  storedKinds((kind) => MESSAGE_KINDS[kind].category === category);

/** What a creator's pause holds back. */
export const PAUSED_KINDS = storedKinds((kind) => MESSAGE_KINDS[kind].pausable);

/**
 * Writes down what somebody did, against the last email from a variant that they had had by then,
 * as a lead or since they signed up, if that is no more than `fast_signal_hours` ago. Whoever does
 * the same twice after an email has reacted to it once, and to most emails nobody reacts at all:
 * then nothing is written. `kinds` are the emails it can be about; left out, any.
 */
export async function recordReaction(
  tx: postgres.TransactionSql,
  who: Reactor,
  reaction: Reaction,
  { at, kinds = null }: { at: Date; kinds?: readonly StoredMessageKind[] | null },
): Promise<void> {
  const { creatorId = null, leadId = null } = who;
  const address = who.email === undefined ? null : normalizeEmail(who.email);
  await tx`
    WITH named AS (
      SELECT id AS creator_id, NULL::uuid AS lead_id FROM creators WHERE id = ${creatorId}::uuid
      UNION ALL
      SELECT creator_id, id FROM leads WHERE id = ${leadId}::uuid OR email_normalized = ${address}
      UNION ALL
      SELECT c.id, NULL FROM creators c JOIN users u ON u.id = c.user_id
      WHERE u.email_normalized = ${address} AND u.deleted_at IS NULL
    ), theirs AS (
      SELECT creator_id, lead_id FROM named
      UNION
      SELECT l.creator_id, l.id FROM leads l JOIN named USING (creator_id)
    )
    INSERT INTO message_reactions (message_id, reaction, at)
    SELECT id, ${reaction}, ${at} FROM messages
    WHERE (creator_id = ANY (ARRAY(SELECT creator_id FROM theirs))
           OR lead_id = ANY (ARRAY(SELECT lead_id FROM theirs)))
      AND variant_id IS NOT NULL AND sent_at <= ${at}
      AND sent_at > ${at}::timestamptz - make_interval(hours => ${terms.fast_signal_hours})
      AND (${kinds && [...kinds]}::text[] IS NULL OR kind = ANY (${kinds && [...kinds]}::text[]))
    ORDER BY sent_at DESC, id DESC
    LIMIT 1
    ON CONFLICT DO NOTHING
  `;
}
