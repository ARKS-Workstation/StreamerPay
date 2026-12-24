import { randomBytes } from 'node:crypto';

import { notifyTokenHash } from '@sp/domain';

import { withAdmin } from './db';

/** The three seeded games, by slug. */
export type StoreGame = 'horror' | 'cozy' | 'szr';

/**
 * The link of a notify-me sign-up's email. The database keeps only a hash of its secret, and the
 * key that makes it is the server's own, so the sign-up is given a secret that the check knows.
 */
export async function linkFor(signupId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await withAdmin(
    (sql) => sql`
      UPDATE notify_signups SET confirm_token_hash = ${notifyTokenHash(token)} WHERE id = ${signupId}
    `,
  );
  return `/notify/confirm?t=${token}`;
}

/** The link of a sign-up as the form leaves it, made without the form. */
export async function signupLink(
  email: string,
  {
    game = 'horror',
    code = null,
    hoursAgo = 0,
    confirmed = false,
  }: { game?: StoreGame; code?: string | null; hoursAgo?: number; confirmed?: boolean } = {},
): Promise<string> {
  const [row] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      INSERT INTO notify_signups (id, game_id, email, email_normalized, creator_code_id,
                                  confirm_token_hash, consent_version, created_at, confirmed_at)
      VALUES (gen_random_uuid(), (SELECT id FROM games WHERE slug = ${game}), ${email}, ${email},
              (SELECT id FROM creator_codes WHERE code = ${code}), ${randomBytes(32).toString('hex')},
              1, now() - ${`${hoursAgo} hours`}::interval, CASE WHEN ${confirmed} THEN now() END)
      RETURNING id
    `,
  );
  return linkFor(row?.id ?? '');
}
