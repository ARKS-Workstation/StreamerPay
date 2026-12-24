import { RELEASE_TOKEN_HOURS } from '@sp/config';
import { newOpaqueToken, readOpaqueToken, sameHash } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit, writeAudit } from './audit';

/**
 * What `release-cli` signs in with (plan 8.4). The console takes only a founder's passkey session,
 * and a terminal has none, so a founder makes a release token in the console and pastes it into the
 * command. It lasts `RELEASE_TOKEN_HOURS`, each founder has one at a time, and it lists and registers
 * releases, nothing else. Whoever steals one still needs the offline release key to register
 * anything, and the console to publish it.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** Makes a founder's release token, which is shown once, and ends the one they had. */
export async function issueReleaseToken(
  sql: postgres.Sql,
  input: { founderId: string; reason: string; now: Date },
): Promise<{ token: string; expiresAt: Date }> {
  const { id, token, hash } = newOpaqueToken('release_token');
  return withAudit(
    sql,
    {
      actor: `founder:${input.founderId}`,
      action: 'release_token.make',
      entity: `release_token:${id}`,
      reason: input.reason,
      now: input.now,
    },
    async (tx, now) => {
      // Two presses at once: the second waits, and ends the first one's token.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`release_token:${input.founderId}`}, 0))`;
      await endReleaseTokens(tx, input.founderId, now);
      const expiresAt = new Date(now.getTime() + RELEASE_TOKEN_HOURS * 3_600_000);
      await tx`
        INSERT INTO release_tokens (id, user_id, token_hash, created_at, expires_at)
        VALUES (${id}, ${input.founderId}, ${hash}, ${now}, ${expiresAt})
      `;
      return {
        before: null,
        after: { expiresAt: expiresAt.toISOString() },
        result: { token, expiresAt },
      };
    },
  );
}

/** Who a release token stands for: a live founder. Null for one that ended, or never was. */
export async function readReleaseToken(
  sql: Sql,
  token: string | null,
  now: Date,
): Promise<{ id: string; founderId: string } | null> {
  const read = token === null ? null : readOpaqueToken('release_token', token);
  if (!read) return null;
  const [row] = await sql<{ user_id: string; token_hash: string }[]>`
    SELECT t.user_id, t.token_hash
    FROM release_tokens t
    JOIN founders f ON f.user_id = t.user_id
    JOIN users u ON u.id = f.user_id
    WHERE t.id = ${read.id} AND t.ended_at IS NULL AND t.expires_at > ${now}
      AND u.deleted_at IS NULL
  `;
  if (!row || !sameHash(row.token_hash, read.hash)) return null;
  await sql`UPDATE release_tokens SET last_used_at = ${now} WHERE id = ${read.id}`;
  return { id: read.id, founderId: row.user_id };
}

/** The release token a founder has now, if any: when it was made and ends, never the token. */
export async function liveReleaseToken(
  sql: Sql,
  founderId: string,
  now: Date,
): Promise<{ createdAt: Date; expiresAt: Date; lastUsedAt: Date | null } | null> {
  const [row] = await sql<{ created_at: Date; expires_at: Date; last_used_at: Date | null }[]>`
    SELECT created_at, expires_at, last_used_at FROM release_tokens
    WHERE user_id = ${founderId} AND ended_at IS NULL AND expires_at > ${now}
  `;
  return row
    ? { createdAt: row.created_at, expiresAt: row.expires_at, lastUsedAt: row.last_used_at }
    : null;
}

/** Ends whatever release token a person has. Returns the ID of the one that ended, if any. */
export async function endReleaseTokens(
  sql: Sql,
  userId: string,
  now: Date,
): Promise<string | null> {
  const [ended] = await sql<{ id: string }[]>`
    UPDATE release_tokens SET ended_at = ${now} WHERE user_id = ${userId} AND ended_at IS NULL
    RETURNING id
  `;
  return ended?.id ?? null;
}

/** A founder ends their own release token. False if they had none. */
export async function endOwnReleaseToken(
  sql: postgres.Sql,
  input: { founderId: string; now: Date },
): Promise<boolean> {
  return sql.begin(async (tx) => {
    const id = await endReleaseTokens(tx, input.founderId, input.now);
    if (!id) return false;
    await writeAudit(
      tx,
      {
        actor: `founder:${input.founderId}`,
        action: 'release_token.end',
        entity: `release_token:${id}`,
      },
      input.now,
    );
    return true;
  });
}
