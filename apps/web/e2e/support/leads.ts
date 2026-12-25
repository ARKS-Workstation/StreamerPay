import { randomUUID } from 'node:crypto';

import { createLeadWave, decideQueueItem, recordLeadEngaged } from '@sp/db';

import { e2eState, withAdmin } from './db';
import { openReplyItem, sealing, storeLeadReply } from './replies';

const EMAIL = 'visual.maya.lead@example.test';
/** In a year that is over: the metrics count the first emails of the last weeks (11.8), not these. */
const on = (time: string) => new Date(`2025-11-${time}:00Z`);

/**
 * A lead whose page in the console has everything on it, on fixed days: a wave, E1, what they wrote
 * back, a founder's answer, and the stages that they reached. Made once for each server; returns
 * its ID.
 */
export async function leadWithHistory(): Promise<string> {
  const { founderUserId: founderId } = e2eState();
  const { id, made } = await withAdmin(async (sql) => {
    const [made] = await sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, name, form_date, channel_url_hint,
                         import_batch_id, mx_ok)
      VALUES (${EMAIL}, ${EMAIL}, 'Maya', '2025-09-14', 'https://www.twitch.tv/maya_plays',
              ${randomUUID()}, true)
      ON CONFLICT DO NOTHING RETURNING id
    `;
    const [lead] = await sql<{ id: string }[]>`
      UPDATE leads SET created_at = ${on('02T10:00')} WHERE email = ${EMAIL} RETURNING id
    `;
    return { id: lead?.id ?? '', made: made !== undefined };
  });
  if (!made) return id;

  await withAdmin(async (sql) => {
    await sql`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (${id}, 'lead.imported', ${on('02T10:00')}, 'csv_import')
    `;
    await sql.begin((tx) =>
      createLeadWave(tx, {
        ...{ startsAt: on('03T15:00'), leadIds: [id] },
        ...{ createdBy: founderId, now: on('02T10:05') },
      }),
    );
    const email = randomUUID();
    await sql`
      INSERT INTO messages (id, recipient, lead_id, kind, sequence_step, template_id,
                            idempotency_key, sent_at)
      VALUES (${email}, ${EMAIL}, ${id}, 'sequence', 1, 'lead.e1', ${`sequence:${email}`},
              ${on('03T15:01')})
    `;
    await sql`INSERT INTO message_reactions VALUES (${email}, 'replied', ${on('04T08:14')})`;
  });

  const replyId = await storeLeadReply({
    lead: { id, email: EMAIL },
    at: on('04T08:14'),
    subject: 'Re: About the revenue from your streams',
    text: 'Hi,\n\nIs this for real? I play horror most nights, for example https://www.twitch.tv/maya_plays/videos?filter=archives&sort=time&range=all&from=2025-01-01.\n\nWhat do I get when somebody buys a game with my code?\n\nMaya',
    classification: {
      summary: 'Asks what they earn when somebody buys a game with their code.',
      channel_urls: ['https://www.twitch.tv/maya_plays'],
      question_topics: ['earnings'],
      category: 'question',
      confidence: 'high',
      needs_human: false,
    },
  });
  const item = await openReplyItem(
    replyId,
    { why: 'They ask a question', category: 'question', topics: ['earnings'] },
    on('04T08:15'),
  );
  await withAdmin(async (sql) => {
    await recordLeadEngaged(sql, { leadId: id, now: on('04T08:15'), source: 'reply_classifier' });
    await decideQueueItem(sql, item, {
      ...{ founderId, decision: 'answer', now: on('04T16:30') },
      letter: {
        subject: 'Re: About the revenue from your streams',
        text: 'It is. You get 30% of each sale after sales tax and card fees, for every copy that somebody buys with your code.',
        signature: 'Alex',
        ...{ accepted: [], sealing: sealing(), requestId: 'req_e2e' },
        // No worker runs here: the email went when it says below.
        queue: { send: () => Promise.resolve('e2e') },
      },
    });
    await sql`
      UPDATE messages SET sent_at = ${on('04T16:31')} WHERE lead_id = ${id} AND kind = 'reply'
    `;
  });
  return id;
}
