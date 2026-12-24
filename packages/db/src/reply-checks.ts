import { REPLY_CHECKS_A_WEEK } from '@sp/config';
import type { Keyring, ReplyCategory, ReplyClassification, ReplyStage } from '@sp/domain';
import type postgres from 'postgres';

import { openQueueItem } from './founder-queue';
import { openReplyWords, SORTED_WITHOUT_CLAUDE, type SealedReply } from './reply-record';

/**
 * How well replies are sorted (plan 11.3, P23). A founder sees what the model was unsure of, and
 * what its category leaves to them. A mistake that it was sure of closes a lead or stops our mail,
 * and nobody would know: so a few of the replies that code dealt with come to the queue every week,
 * picked at random, for a founder to confirm or correct. What founders file replies under is the
 * test set for changes to the prompt (`pnpm eval:replies --from-db`).
 */

/** Days after which a reply is no longer picked: it has waited too long for anything to be put right. */
const PICKED_WITHIN_DAYS = 7;

/**
 * Opens this week's checks, or what is still missing of them, and returns how many it opened. Those
 * of an earlier week that still wait count too, so they never pile up. A week starts on Monday, UTC.
 */
export async function openReplyChecks(sql: postgres.Sql, now: Date): Promise<number> {
  return sql.begin(async (tx) => {
    // Two runs at once count each other's.
    await tx`SELECT pg_advisory_xact_lock(hashtext('reply_checks'))`;
    const picked = await tx<{ id: string; category: ReplyCategory }[]>`
      SELECT r.id, r.classification->>'category' AS category
      FROM inbound_replies r
      WHERE r.settled_at IS NOT NULL AND r.human_label IS NULL AND r.classification IS NOT NULL
        AND r.model <> ALL (${Object.values(SORTED_WITHOUT_CLAUDE)})
        AND r.received_at > ${now}::timestamptz - make_interval(days => ${PICKED_WITHIN_DAYS})
        AND NOT EXISTS (
          SELECT 1 FROM founder_queue_items q
          WHERE q.kind IN ('reply', 'reply_check') AND q.subject = 'inbound_reply:' || r.id::text
        )
      ORDER BY random()
      LIMIT (
        SELECT greatest(${REPLY_CHECKS_A_WEEK} - count(*), 0) FROM founder_queue_items
        WHERE kind = 'reply_check'
          AND (status = 'open' OR created_at >= date_trunc('week', ${now}::timestamptz, 'UTC'))
      )
    `;
    for (const { id, category } of picked) {
      await openQueueItem(tx, {
        kind: 'reply_check',
        subject: `inbound_reply:${id}`,
        evidence: { category },
        now,
      });
    }
    return picked.length;
  });
}

/** A reply with the category it belongs in, and what the model is told beside its words. */
export interface LabelledReply {
  id: string;
  category: ReplyCategory;
  stage: ReplyStage;
  subject: string;
  text: string;
}

/** A reply that a founder filed. */
export interface FiledReply extends LabelledReply {
  /** What the model made of it when it came; null when the model never sorted it. */
  said: { model: string; output: ReplyClassification } | null;
}

export interface FiledReplies {
  replies: FiledReply[];
  /** How many could not be opened with the keys given. */
  unopened: number;
}

/**
 * Every reply that carries a founder's category, the oldest first, with its words opened. The stage
 * is the one the sender was at when they wrote, since what followed from their reply would give its
 * category away.
 */
export async function filedReplies(sql: postgres.Sql, sealing: Keyring): Promise<FiledReplies> {
  const rows = await sql<
    (SealedReply & {
      category: ReplyCategory;
      stage: ReplyStage;
      model: string | null;
      classification: ReplyClassification | null;
    })[]
  >`
    SELECT r.id, r.body_encrypted, r.body_key_version, r.human_label AS category, r.model,
           r.classification,
           CASE
             WHEN r.creator_id IS NOT NULL THEN 'signed_up'
             WHEN r.lead_id IS NULL THEN 'stranger'
             WHEN EXISTS (
               SELECT 1 FROM leads l JOIN suppressions s USING (email_normalized)
               WHERE l.id = r.lead_id AND s.created_at < r.received_at
             ) OR EXISTS (
               SELECT 1 FROM inbound_replies b
               WHERE b.lead_id = r.lead_id AND b.settled_at < r.received_at
                 AND coalesce(b.human_label, b.classification->>'category') = 'not_a_streamer'
             ) THEN 'closed'
             WHEN EXISTS (
               SELECT 1 FROM funnel_events f
               WHERE f.subject_id = r.lead_id AND f.event = 'lead.engaged'
                 AND f.occurred_at < r.received_at
             ) THEN 'engaged'
             ELSE 'invited'
           END AS stage
    FROM inbound_replies r WHERE r.human_label IS NOT NULL
    ORDER BY r.received_at, r.id
  `;
  const replies: FiledReply[] = [];
  for (const { category, stage, model, classification, ...sealed } of rows) {
    let words;
    try {
      words = openReplyWords(sealing, sealed);
    } catch {
      // Sealed with a key that we no longer have.
      continue;
    }
    const byClaude = model !== null && !Object.hasOwn(SORTED_WITHOUT_CLAUDE, model);
    replies.push({
      id: sealed.id,
      category,
      stage,
      subject: words.subject,
      text: words.text,
      said: byClaude && classification ? { model, output: classification } : null,
    });
  }
  return { replies, unopened: rows.length - replies.length };
}
