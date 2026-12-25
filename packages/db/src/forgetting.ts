import type postgres from 'postgres';

/**
 * Deletes what the Privacy Policy gives a period to and the application may not delete itself
 * (M1b.47; docs/db.md, "How long things are kept"): each asks a database function (migration 0101),
 * which refuses what is younger than its period. The retention job (`apps/worker`) calls them.
 */

export interface OldRows {
  /** What is older than this goes. */
  before: Date;
  /** At most this many at once, the oldest first. */
  limit: number;
}

const forget =
  (name: string) =>
  async (sql: postgres.Sql, { before, limit }: OldRows): Promise<number> => {
    const [row] = await sql<{ count: number }[]>`SELECT ${sql(name)}(${before}, ${limit}) AS count`;
    return row?.count ?? 0;
  };

/** Where streamers opened their dashboards from. */
export const forgetSightings = forget('forget_sightings');
/** Notify-me sign-ups that nobody confirmed. */
export const forgetUnconfirmedSignups = forget('forget_unconfirmed_signups');
/** Confirmed ones, after their launch email, or after the list closed without one for them. */
export const forgetLaunchSignups = forget('forget_launch_signups');
/** The hash of the network that a notify-me sign-up came from, and not the sign-up. */
export const forgetSignupNetworks = forget('forget_signup_networks');
/** Leads we have not written to for a year, with every email to them. */
export const forgetLeads = forget('forget_leads');
/** What people wrote to us, with our drafts and answers. */
export const forgetReplies = forget('forget_replies');
/** Conversations with buyers whose last message is long ago, with the emails of our answers. */
export const forgetSupport = forget('forget_support');
/** Bounces and complaints about emails that we have no other record of. */
export const forgetEmailNotices = forget('forget_email_notices');
/** What the founders decided about the cases in their queue. */
export const forgetQueueItems = forget('forget_queue_items');
/** The totals and milestones of closed accounts; the count is of accounts. */
export const forgetClosedCounts = forget('forget_closed_counts');
