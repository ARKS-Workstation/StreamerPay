import type postgres from 'postgres';

/** What recording a lead's event did. */
export type LeadEventOutcome = 'recorded' | 'already_recorded' | 'unknown_lead';

/** Where an engagement came from (plan 11.7): a completed sign-in, or a person's reply. */
export type EngagementSource = 'oauth_callback' | 'reply_classifier';

interface LeadEvent {
  leadId: string;
  /** The email whose button or thread brought the lead: its variant is credited (T34). */
  messageId?: string | null;
  now: Date;
}

/**
 * Records `event` for a lead once, credited to the variant of the email that brought them. The
 * lead's row is locked first, so two at once record one; `engage` also moves a lead that is still
 * waiting or in its sequence to `engaged`, which stops the sequence (11.2).
 */
async function recordOnce(
  tx: postgres.TransactionSql,
  event: 'lead.engaged' | 'lead.join_clicked',
  source: string,
  input: LeadEvent,
  engage: boolean,
): Promise<LeadEventOutcome> {
  const [lead] = await tx<{ id: string }[]>`
    SELECT id FROM leads WHERE id = ${input.leadId} FOR UPDATE
  `;
  if (!lead) return 'unknown_lead';
  const [seen] = await tx`
    SELECT 1 FROM funnel_events WHERE subject_id = ${input.leadId} AND event = ${event} LIMIT 1
  `;
  if (seen) return 'already_recorded';
  await tx`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source, variant_id)
    VALUES (
      ${input.leadId}, ${event}, ${input.now}, ${source},
      (SELECT variant_id FROM messages
       WHERE id = ${input.messageId ?? null}::uuid AND lead_id = ${input.leadId})
    )
  `;
  if (engage) {
    await tx`
      UPDATE leads SET status = 'engaged'
      WHERE id = ${input.leadId} AND status IN ('imported', 'in_sequence')
    `;
  }
  return 'recorded';
}

/**
 * A lead pressed a sign-in button on `/join` (plan 11.2): a person, since link scanners follow
 * links and never press buttons. Recorded once as `lead.join_clicked`, with the email's variant.
 * It is not yet engagement: that is a completed sign-in or a reply (11.7, T34), so a lead who
 * turns back at the platform's consent screen stays in the sequence.
 */
export function recordJoinClick(sql: postgres.Sql, click: LeadEvent): Promise<LeadEventOutcome> {
  return sql.begin((tx) => recordOnce(tx, 'lead.join_clicked', 'join_click', click, false));
}

/**
 * A lead engaged (plan 11.7, S1): a completed sign-in (the OAuth callback, with the lead token
 * carried in its state, or with the lead's own address) or a human reply (the reply classifier).
 * Recorded once as `lead.engaged`, credited to the email's variant when we know the email (T34's
 * fast signal); the lead becomes `engaged` and its sequence stops (11.2).
 */
export function recordLeadEngaged(
  sql: postgres.Sql,
  engagement: LeadEvent & { source: EngagementSource },
): Promise<LeadEventOutcome> {
  return sql.begin((tx) => recordLeadEngagedWithin(tx, engagement));
}

/** `recordLeadEngaged` as part of the caller's transaction. */
export function recordLeadEngagedWithin(
  tx: postgres.TransactionSql,
  engagement: LeadEvent & { source: EngagementSource },
): Promise<LeadEventOutcome> {
  return recordOnce(tx, 'lead.engaged', engagement.source, engagement, true);
}
