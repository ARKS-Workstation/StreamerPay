import { CRASH_UPLOAD_MINUTES, OFFLINE_QUEUE_DAYS } from '@sp/config';
import type postgres from 'postgres';

import { believed } from './play';
import type { ReleasePlatform } from './releases';

/**
 * Crash reports (plan 8.2, 8.6). The next time a game starts after a crash, and if its player says
 * yes, it reports the crash and sends its own log of that session straight to the `crash-logs`
 * bucket. Both are kept for 90 days (P20).
 */

/** Where crash logs go: the `crash-logs` bucket, an `ObjectStorage` of `@sp/integrations`. */
export interface CrashLogStore {
  /** Signs a URL that takes one file of this size and type from `from` on. No network. */
  presignPut(
    key: string,
    options: { from: Date; expiresInSeconds: number; contentLength: number; contentType: string },
  ): Promise<{ url: string; headers: Record<string, string> }>;
}

export interface CrashReport {
  /** Made by the game; a crash counts once. */
  crashId: string;
  /** The game's permanent ID, its slug. */
  game: string;
  installId: string;
  version: string;
  platform: ReleasePlatform;
  /** The same for the same crash on another computer. */
  signatureHash: string;
  /** By the device's clock. */
  occurredAt: Date;
  /** What the game wants to send, or null when it has no log. */
  log: { contentLength: number; contentType: 'text/plain' | 'application/gzip' } | null;
}

export interface CrashLogUpload {
  /** Works for anybody until `expiresAt`: it goes to the game, and into no log. */
  url: string;
  /** What has to be sent with it, as it is. */
  headers: Record<string, string>;
  expiresAt: Date;
}

export type CrashReportResult =
  /** `upload` is null when there is nothing to send. */
  { status: 'reported'; upload: CrashLogUpload | null } | { status: 'no_game' };

/**
 * Keeps a crash report, and says where its log goes. `logs` is null on a service that has no key
 * for the bucket.
 *
 * A game that could not send the log before the URL ran out reports the crash again. The first
 * report stands, and there is another URL for the same log while a game may still have it. Under an
 * ID that is another install's there is nothing to send, so nobody can replace a log of theirs.
 */
export async function reportCrash(
  tx: postgres.TransactionSql,
  logs: CrashLogStore | null,
  report: CrashReport,
  now: Date = new Date(),
): Promise<CrashReportResult> {
  const { crashId, game, installId, version, platform, signatureHash, occurredAt, log } = report;
  const [found] = await tx<{ id: string }[]>`SELECT id FROM games WHERE slug = ${game}`;
  if (!found) return { status: 'no_game' };
  // The game keeps its report until it gets an answer, so nothing is lost by failing here.
  if (log && !logs) {
    throw new Error('there is a crash log to send, and CRASH_LOGS_ACCESS_KEY_ID is not set');
  }

  const suffix = log?.contentType === 'application/gzip' ? 'log.gz' : 'log';
  await tx`
    INSERT INTO crash_reports (id, game_id, install_id, version, platform, signature_hash,
                               log_object_key, occurred_at, created_at)
    VALUES (${crashId}, ${found.id}, ${installId}, ${version}, ${platform}, ${signatureHash},
            ${log && `${game}/${crashId}.${suffix}`}, ${believed(occurredAt, now)}, ${now})
    ON CONFLICT (id) DO NOTHING
  `;
  const waiting = new Date(now.getTime() - OFFLINE_QUEUE_DAYS * 86_400_000);
  const [kept] = await tx<{ key: string | null }[]>`
    SELECT log_object_key AS key FROM crash_reports
    WHERE id = ${crashId} AND game_id = ${found.id} AND install_id = ${installId}
      AND created_at > ${waiting}
  `;
  if (!log || !logs || !kept?.key) return { status: 'reported', upload: null };

  const from = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const expiresInSeconds = CRASH_UPLOAD_MINUTES * 60;
  const { url, headers } = await logs.presignPut(kept.key, { from, expiresInSeconds, ...log });
  const expiresAt = new Date(from.getTime() + expiresInSeconds * 1000);
  return { status: 'reported', upload: { url, headers, expiresAt } };
}

/**
 * Deletes the reports that came before `before`, `limit` at most and the oldest first, and says how
 * many there were. Their logs go by the bucket's own rule (docs/infra.md).
 */
export async function dropCrashReports(
  sql: postgres.Sql,
  { before, limit }: { before: Date; limit: number },
): Promise<number> {
  const { count } = await sql`
    DELETE FROM crash_reports WHERE id IN (
      SELECT id FROM crash_reports WHERE created_at < ${before} ORDER BY created_at LIMIT ${limit}
    )
  `;
  return count;
}

/** Until then a link that a game was given before may still work, and bring the log once more. */
const LINKS_RUN_OUT_MINUTES = 4 * CRASH_UPLOAD_MINUTES;

/**
 * Where the logs of deleted accounts are (`forget_player`; Privacy Policy 23.1), the first ones first
 * and `limit` at most. Their reports are gone, so nothing here says whose they were.
 */
export async function forgottenLogs(
  sql: postgres.Sql,
  { limit = 1000, now = new Date() }: { limit?: number; now?: Date } = {},
): Promise<string[]> {
  const before = new Date(now.getTime() - LINKS_RUN_OUT_MINUTES * 60_000);
  const rows = await sql<{ key: string }[]>`
    SELECT object_key AS key FROM forgotten_crash_logs WHERE forgotten_at < ${before}
    ORDER BY forgotten_at, object_key LIMIT ${limit}
  `;
  return rows.map(({ key }) => key);
}

/** The file is deleted, so nobody has to know any more where it was. */
export async function dropForgottenLog(sql: postgres.Sql, key: string): Promise<void> {
  await sql`DELETE FROM forgotten_crash_logs WHERE object_key = ${key}`;
}
