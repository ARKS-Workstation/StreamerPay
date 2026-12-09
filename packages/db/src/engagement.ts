import type postgres from 'postgres';

/** What a press of a `/join` sign-in button did for its lead. */
export type JoinClick = 'recorded' | 'already_engaged' | 'unknown_lead';

/**
 * A lead pressed a sign-in button on `/join` (plan 11.2): a person, since link scanners follow
 * links and never press buttons. The lead is engaged (`lead.engaged`, 11.7), credited to the
 * variant of the email whose button brought them (T34), once: a second press records nothing.
 * A lead still waiting or in its sequence becomes `engaged`, which stops the sequence (11.2);
 * one that has already stopped (unsubscribed, signed up) keeps its status.
 */
export async function recordJoinClick(
  sql: postgres.Sql,
  click: { leadId: string; messageId: string; now: Date },
): Promise<JoinClick> {
  return sql.begin(async (tx) => {
    // One press at a time per lead, so two at once record one event.
    const [lead] = await tx<{ id: string }[]>`
      SELECT id FROM leads WHERE id = ${click.leadId} FOR UPDATE
    `;
    if (!lead) return 'unknown_lead';
    const [seen] = await tx`
      SELECT 1 FROM funnel_events WHERE subject_id = ${click.leadId} AND event = 'lead.engaged'
      LIMIT 1
    `;
    if (seen) return 'already_engaged';
    await tx`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source, variant_id)
      VALUES (
        ${click.leadId}, 'lead.engaged', ${click.now}, 'join_click',
        (SELECT variant_id FROM messages WHERE id = ${click.messageId} AND lead_id = ${click.leadId})
      )
    `;
    await tx`
      UPDATE leads SET status = 'engaged'
      WHERE id = ${click.leadId} AND status IN ('imported', 'in_sequence')
    `;
    return 'recorded';
  });
}
