import type postgres from 'postgres';

/** What shows that a streamer's link is live (plan 11.7, P32), and who puts it down. */
export type LinkLiveSource =
  /** Somebody else than the streamer opened it (`recordVisit`). */
  | 'visit_logger'
  /** A notify-me sign-up through it was confirmed, and counts for them (`confirmNotifySignup`). */
  | 'notify_confirm';

/**
 * Puts down that a streamer's link is live since `at`: a stage of the funnel (11.7, S3), so only
 * the first time counts. Not for a streamer who is suspended or has closed their account; whoever
 * comes through their link once they are back is then the first. In the transaction that writes the
 * visit or the sign-up down.
 */
export async function recordLinkLive(
  tx: postgres.TransactionSql,
  { creatorId, at, source }: { creatorId: string; at: Date; source: LinkLiveSource },
): Promise<void> {
  await tx`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    SELECT id, 'creator.link_live', ${at}, ${source} FROM creators
    WHERE id = ${creatorId} AND status IN ('active', 'paused')
    ON CONFLICT DO NOTHING
  `;
}
