import { channelUrlHint, normalizeEmail, type ReplyingLead } from '@sp/domain';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import { stopWriting } from './reply-record';

/**
 * Old replies to the form's automatic email (plan 11.1 step 4), the database's part: whose they
 * are, and the channel links that a lead gets from them. Nothing here makes a lead, records a
 * reply as engagement (it came before we wrote), or keeps what anyone wrote.
 */

/** Finds the lead behind an address, for any number of them: every lead is read once. */
export async function replyingLeads(
  sql: postgres.Sql,
): Promise<(email: string) => ReplyingLead | undefined> {
  const rows = await sql<(ReplyingLead & { address: string })[]>`
    SELECT l.id AS "leadId", l.email_normalized AS address,
           l.channel_url_hint IS NOT NULL AS "hasLink",
           l.creator_id IS NOT NULL OR EXISTS (
             SELECT 1 FROM users u JOIN creators c ON c.user_id = u.id
             WHERE u.email_normalized = l.email_normalized AND u.deleted_at IS NULL
           ) AS joined,
           EXISTS (
             SELECT 1 FROM suppressions s WHERE s.email_normalized = l.email_normalized
           ) AS suppressed
    FROM leads l
  `;
  const byAddress = new Map(rows.map(({ address, ...lead }) => [address, lead]));
  return (email) => {
    try {
      return byAddress.get(normalizeEmail(email));
    } catch {
      return undefined;
    }
  };
}

/** What an import writes, as whoever runs it has seen it. */
export interface ReplyImport {
  /** Channel links as `channelUrlHint` writes them. */
  links: readonly { leadId: string; url: string }[];
  /** The leads who asked us to stop writing. */
  stops: readonly string[];
}

/**
 * Gives leads the channel links from their old replies and stops writing to those who asked us
 * to, in one transaction with its audit row. A lead that has a link by now keeps it, so running
 * the same file again changes nothing. Returns what was done.
 */
export async function importReplies(
  sql: postgres.Sql,
  { links, stops }: ReplyImport,
  batch: { id: string; actor: string; file: string; now: Date },
): Promise<{ linked: number; stopped: number }> {
  for (const { url } of links) {
    if (channelUrlHint(url) !== url) throw new Error('not a channel link');
  }
  return sql.begin(async (tx) => {
    // The leads who stop come first, and get no link: nobody will write to them.
    const stopping = await tx<{ id: string; email: string }[]>`
      SELECT l.id, l.email FROM leads l
      WHERE l.id = ANY (${[...stops]}::uuid[]) AND NOT EXISTS (
        SELECT 1 FROM suppressions s WHERE s.email_normalized = l.email_normalized
      )
    `;
    if (stopping.length > 0) {
      const addresses = stopping.map(({ email }) => email);
      // They answered the form's email, and none of ours.
      await stopWriting(tx, addresses, { source: 'reply_import', now: batch.now, askedAt: null });
    }
    const linked = await tx`
      UPDATE leads l SET channel_url_hint = v.url
      FROM unnest(${links.map(({ leadId }) => leadId)}::uuid[], ${links.map(({ url }) => url)}::text[])
        AS v (lead_id, url)
      WHERE l.id = v.lead_id AND l.channel_url_hint IS NULL AND l.id <> ALL (${[...stops]}::uuid[])
    `;
    const done = { linked: linked.count, stopped: stopping.length };
    if (done.linked + done.stopped > 0) {
      await writeAudit(
        tx,
        {
          actor: batch.actor,
          action: 'lead.import_replies',
          entity: `lead_reply_import:${batch.id}`,
          after: { file: batch.file, ...done },
        },
        batch.now,
      );
    }
    return done;
  });
}
