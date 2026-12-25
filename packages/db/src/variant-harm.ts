import { terms } from '@sp/config';
import { variantHarms, type VariantResults } from '@sp/domain';
import type postgres from 'postgres';

import { openQueueItem } from './founder-queue';
import { variantEmails } from './variants';

/** What an approved variant did, beside the step's others (plan 11.6, P25). */
async function compare(
  tx: postgres.TransactionSql,
  variant: { id: string; step: string },
  { since, until }: { since: Date | null; until: Date },
): Promise<{ own: VariantResults; others: VariantResults }> {
  const rows = await tx<(VariantResults & { own: boolean })[]>`
    SELECT v.id = ${variant.id} AS own, count(*)::int AS sends,
           count(*) FILTER (WHERE e.harmed)::int AS harmed,
           count(*) FILTER (WHERE e.paused)::int AS paused
    FROM (${variantEmails(tx)}) e JOIN message_variants v ON v.id = e.variant_id
    WHERE v.step = ${variant.step} AND e.sent_at <= ${until}
      AND (${since}::timestamptz IS NULL OR e.sent_at > ${since}::timestamptz)
    GROUP BY 1
  `;
  const results = (own: boolean): VariantResults => {
    const { sends = 0, harmed = 0, paused = 0 } = rows.find((row) => row.own === own) ?? {};
    return { sends, harmed, paused };
  };
  return { own: results(true), others: results(false) };
}

/** Puts one variant before the founders if it does harm. True when it did. */
async function report(tx: postgres.TransactionSql, id: string, now: Date): Promise<boolean> {
  const subject = `message_variant:${id}`;
  // One that waits for a founder is not counted again. A founder who decides at this moment goes
  // first, and what they decide is read below.
  const waiting = await tx`
    SELECT 1 FROM founder_queue_items
    WHERE kind = 'variant_harm' AND subject = ${subject} AND status = 'open'
    FOR UPDATE
  `;
  if (waiting.length > 0) return false;
  const [variant] = await tx<{ id: string; step: string; subject: string }[]>`
    SELECT id, step, subject_template AS subject FROM message_variants
    WHERE id = ${id} AND status = 'approved' FOR NO KEY UPDATE
  `;
  if (!variant) return false;
  const [kept] = await tx<{ until: Date }[]>`
    SELECT (evidence->>'until')::timestamptz AS until FROM founder_queue_items
    WHERE kind = 'variant_harm' AND subject = ${subject} AND resolution = 'keep'
    ORDER BY resolved_at DESC LIMIT 1
  `;
  const since = kept?.until ?? null;
  const until = new Date(now.getTime() - terms.fast_signal_hours * 3_600_000);
  const { own, others } = await compare(tx, variant, { since, until });
  const what = variantHarms(own, others);
  if (what.length === 0) return false;
  const evidence = {
    ...{ subject: variant.subject, what, own, others },
    since: since?.toISOString() ?? null,
    until: until.toISOString(),
  };
  return (await openQueueItem(tx, { kind: 'variant_harm', subject, evidence, now })).opened;
}

/**
 * Puts every approved variant that does harm before the founders, who retire it or keep it (P25),
 * unless it waits for them already. Only emails whose 72 hours are over count, on both sides, and
 * after a founder has kept a variant only those since that count. Returns the variants' IDs.
 */
export async function reportHarmfulVariants(sql: postgres.Sql, now: Date): Promise<string[]> {
  const approved = await sql<{ id: string }[]>`
    SELECT id FROM message_variants WHERE status = 'approved' ORDER BY step, slot
  `;
  const reported: string[] = [];
  for (const { id } of approved) {
    if (await sql.begin((tx) => report(tx, id, now))) reported.push(id);
  }
  return reported;
}
