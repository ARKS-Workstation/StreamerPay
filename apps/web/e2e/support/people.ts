import { randomUUID } from 'node:crypto';

import { signInCreator } from '@sp/db';
import { holdNotice } from '@sp/emails';

import { tellWith } from './account-news';
import { withAdmin } from './db';
import { signupLink } from './notify';
import { OUR_SITE } from './server-env';

const LEAD = 'visual.ronja.lead@example.test';
const ACCOUNT = 'visual.ronja@example.test';
/** In a year that is over: the metrics count the first emails of the last weeks (11.8), not these. */
const on = (time: string) => new Date(`2025-11-${time}:00Z`);

/**
 * A creator whose page under Messages has everything on it, on fixed days: they were a lead at
 * another address, which our emails do not reach any more, they wait for a launch, and we told them
 * something about their account. Made once for each server; returns their ID.
 */
export async function personWithHistory(): Promise<string> {
  const [earlier] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      SELECT c.id FROM creators c JOIN users u ON u.id = c.user_id WHERE u.email = ${ACCOUNT}
    `,
  );
  if (earlier) return earlier.id;

  const creatorId = await withAdmin(async (sql) => {
    const [lead] = await sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, name, form_date, import_batch_id, mx_ok,
                         created_at)
      VALUES (${LEAD}, ${LEAD}, 'Ronja', '2025-09-20', ${randomUUID()}, true, ${on('02T10:00')})
      RETURNING id
    `;
    const leadId = lead?.id ?? '';
    await sql`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (${leadId}, 'lead.imported', ${on('02T10:00')}, 'csv_import')
    `;
    const messageId = randomUUID();
    await sql`
      INSERT INTO messages (id, recipient, lead_id, kind, sequence_step, template_id,
                            idempotency_key, provider_id, sent_at)
      VALUES (${messageId}, ${LEAD}, ${leadId}, 'sequence', 1, 'lead.e1',
              ${`sequence:${messageId}`}, ${`e2e-${messageId}`}, ${on('03T15:01')})
    `;
    const made = await signInCreator(sql, {
      ...{ provider: 'twitch', subject: '900000019', email: ACCOUNT, scopes: [] },
      channel: {
        ...{ platform: 'twitch', platformChannelId: '900000019' },
        ...{ displayName: 'RonjaPlays', name: 'ronjaplays' },
      },
      ...{ lead: { leadId, messageId }, inviterId: null, signupsOpen: true },
      now: on('03T18:20'),
    });
    await sql`UPDATE creators SET created_at = ${on('03T18:20')} WHERE id = ${made.creatorId}`;
    await sql`
      INSERT INTO suppressions (email_normalized, reason, source, created_at)
      VALUES (${LEAD}, 'bounce', 'resend:evt_e2e', ${on('05T09:30')})
    `;
    const hold = holdNotice({ reason: 'bank_change', since: on('09T14:00'), origin: OUR_SITE });
    await tellWith(sql, made.creatorId, hold, on('09T14:00'));
    await sql`
      UPDATE messages SET sent_at = ${on('09T14:01')}
      WHERE creator_id = ${made.creatorId} AND template_id = 'account.notice'
    `;
    return made.creatorId;
  });
  await signupLink(ACCOUNT, { game: 'cozy', confirmed: true });
  return creatorId;
}
