import type postgres from 'postgres';

import { copyDetails, copyDetailSections, type CrashLogReader } from './copy-details';
import type { EvidenceSection } from './queue-kinds';

/**
 * What a founder reads about a copy before they decide on its refund (plan 6.6, Refund Policy 7.4 and
 * 8.6). Where it was activated is our own record. The names of the computers and the logs of its
 * crashes are the buyer's to show, with the box of the form.
 */
export async function refundEvidenceOfCopy(
  sql: postgres.Sql,
  refundId: string,
  logs: CrashLogReader | null,
): Promise<EvidenceSection[]> {
  const [request] = await sql<
    { licenceId: string; at: Date; path: string; withDetails: boolean | null }[]
  >`
    SELECT e.id AS "licenceId", q.created_at AS at, q.evidence->>'path' AS path,
           (q.evidence->>'with_details')::boolean AS "withDetails"
    FROM founder_queue_items q JOIN refunds r ON q.subject = 'refund:' || r.id::text
    JOIN entitlements e ON e.order_id = r.order_id
    WHERE q.kind = 'review_refund' AND r.id::text = ${refundId}
  `;
  if (!request) return [];
  const details = await copyDetails(sql, request.licenceId, request.at);
  if (request.withDetails) return copyDetailSections(details, logs);
  const [last] = details.devices.map(({ lastSeen }) => lastSeen).sort((a, b) => +b - +a);
  return [
    {
      heading: 'Activation',
      ...(last ? {} : { text: 'The game was never activated on a computer.' }),
      rows: last
        ? [
            { label: 'Computers', value: { text: String(details.devices.length) } },
            { label: 'Last online', value: { at: last.toISOString() } },
          ]
        : [],
    },
    // Nobody was asked for them when our own rules sent the request here.
    ...(request.path === 'no_playtime' || request.path === 'unclear_playtime'
      ? []
      : [
          {
            heading: 'Crash logs and system details',
            text: 'The buyer chose not to attach them.',
          },
        ]),
  ];
}
