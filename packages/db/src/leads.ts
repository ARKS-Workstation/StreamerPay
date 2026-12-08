import type { CheckedLead, KnownAddresses } from '@sp/domain';
import type postgres from 'postgres';

import { writeAudit } from './audit';

/**
 * Leads from the CSV import (plan 11.1, T28): what the database already knows about a set of
 * addresses, and the import itself.
 */

/** Which of these normalized addresses are already a lead, a creator's account or suppressed. */
export async function knownAddresses(
  sql: postgres.Sql,
  normalized: readonly string[],
): Promise<KnownAddresses> {
  if (normalized.length === 0) {
    return { leads: new Set(), creators: new Set(), suppressed: new Set() };
  }
  const list = [...normalized];
  const [leads, creators, suppressed] = await Promise.all([
    sql<{ email_normalized: string }[]>`
      SELECT email_normalized FROM leads WHERE email_normalized = ANY(${list}::text[])
    `,
    sql<{ email_normalized: string }[]>`
      SELECT u.email_normalized FROM users u JOIN creators c ON c.user_id = u.id
      WHERE u.email_normalized = ANY(${list}::text[])
    `,
    sql<{ email_normalized: string }[]>`
      SELECT email_normalized FROM suppressions WHERE email_normalized = ANY(${list}::text[])
    `,
  ]);
  const set = (rows: { email_normalized: string }[]) =>
    new Set(rows.map((r) => r.email_normalized));
  return { leads: set(leads), creators: set(creators), suppressed: set(suppressed) };
}

/** A lead to store: its checked row and whether its domain's mail check passed. */
export type NewLead = Pick<
  CheckedLead,
  'email' | 'emailNormalized' | 'name' | 'formDate' | 'channelUrlHint'
> & { mxOk: boolean };

/**
 * Stores the leads of one import batch in one transaction, each with one `lead.imported` funnel
 * event (plan 11.1, 11.7), and the batch in the audit log. An address that became a lead in the
 * meantime is skipped, so running the same file again changes nothing. Returns how many rows
 * were written.
 */
export async function importLeads(
  sql: postgres.Sql,
  leads: readonly NewLead[],
  batch: { id: string; actor: string; file: string; now: Date },
): Promise<number> {
  if (leads.length === 0) return 0;
  return sql.begin(async (tx) => {
    let inserted: { id: string }[] = [];
    for (let at = 0; at < leads.length; at += 500) {
      const chunk = leads.slice(at, at + 500).map((lead) => ({
        email: lead.email,
        email_normalized: lead.emailNormalized,
        name: lead.name,
        form_date: lead.formDate,
        import_batch_id: batch.id,
        channel_url_hint: lead.channelUrlHint,
        mx_ok: lead.mxOk,
        created_at: batch.now,
      }));
      const rows = await tx<{ id: string }[]>`
        INSERT INTO leads ${tx(chunk)}
        ON CONFLICT DO NOTHING
        RETURNING id
      `;
      inserted = inserted.concat(rows);
    }
    if (inserted.length === 0) return 0;
    const events = inserted.map((row) => ({
      subject_id: row.id,
      event: 'lead.imported',
      occurred_at: batch.now,
      source: 'csv_import',
    }));
    for (let at = 0; at < events.length; at += 500) {
      await tx`INSERT INTO funnel_events ${tx(events.slice(at, at + 500))}`;
    }
    await writeAudit(
      tx,
      {
        actor: batch.actor,
        action: 'lead.import',
        entity: `lead_import:${batch.id}`,
        after: { file: batch.file, imported: inserted.length },
      },
      batch.now,
    );
    return inserted.length;
  });
}
