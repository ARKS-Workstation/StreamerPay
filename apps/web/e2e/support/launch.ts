import { LAUNCH_STEPS, LAUNCH_TEMPLATE_ID } from '@sp/db';

import { e2eState, withAdmin } from './db';
import { addReleases, removeReleases } from './releases';

/**
 * The horror game before it goes on sale and after (plan 9.5, 15 Launch gate). A game goes on sale once,
 * so whatever a check does with it is taken back past that rule.
 */

/** So many people on its list, whom nobody brought. */
export const listFor = (count: number) =>
  withAdmin(
    (sql) => sql`
      INSERT INTO notify_signups (game_id, email, email_normalized, confirm_token_hash, confirmed_at,
                                  consent_version)
      SELECT g.id, address, address, md5(address) || md5('e2e' || address), now(), 1
      FROM games g, generate_series(1, ${count}) i,
           LATERAL (SELECT 'launch' || i || '@list.example.test') a (address)
      WHERE g.slug = 'horror'
    `,
  );

/** A founder's approval of both wordings of the launch email. */
export const wordLaunch = () =>
  withAdmin(
    (sql) => sql`
      INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template,
                                    signature, status, approved_by, approved_at)
      SELECT step, 3, subject_template, preheader_template, body_template, 'Ada', 'approved',
             ${e2eState().founderUserId}, now()
      FROM message_variants WHERE step IN ${sql(Object.values(LAUNCH_STEPS))} AND slot = 1
    `,
  );

export const buildFor = (platform: 'windows' | 'macos') =>
  addReleases([
    { game: 'horror', version: '1.0.0', manifestSeq: 1, platform, published: '2025-10-01' },
  ]);

/** Ready to go on sale; with `out`, on sale for two hours, and most of its emails have gone. */
export async function prepareLaunch(out: boolean): Promise<void> {
  await undoLaunch();
  await buildFor('windows');
  await wordLaunch();
  await listFor(240);
  if (!out) return;
  await withAdmin((sql) =>
    sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE games SET status = 'on_sale', launched_at = now() - interval '2 hours',
          launch_mail_hours = 24, notify_closed_at = now() - interval '2 hours'
        WHERE slug = 'horror'
      `;
      await tx`
        INSERT INTO messages (recipient, kind, template_id, idempotency_key, notify_signup_id, sent_at)
        SELECT email, 'launch', ${LAUNCH_TEMPLATE_ID}, 'e2e-launch:' || id, id, now()
        FROM notify_signups WHERE email LIKE 'launch%@list.example.test' ORDER BY id LIMIT 182
      `;
    }),
  );
}

export async function undoLaunch(): Promise<void> {
  await removeReleases();
  await withAdmin((sql) =>
    sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM messages WHERE template_id = ${LAUNCH_TEMPLATE_ID}`;
      await tx`DELETE FROM notify_signups WHERE email LIKE 'launch%@list.example.test'`;
      await tx`
        DELETE FROM message_variants WHERE step IN ${tx(Object.values(LAUNCH_STEPS))} AND slot = 3
      `;
      await tx`
        UPDATE games SET status = 'announced', launched_at = NULL, launch_mail_hours = NULL,
          notify_closed_at = NULL, playtest_ends_at = NULL, playtest_told_at = NULL
        WHERE slug = 'horror'
      `;
    }),
  );
}
