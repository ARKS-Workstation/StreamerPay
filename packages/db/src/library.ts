import type postgres from 'postgres';

import type { LicenceKind } from './licences';
import { mayFollow, type ReleaseChannel, type ReleasePlatform } from './releases';

/** The copy of a game that somebody has: one they bought, or one they got for free. */
export type Copy = 'bought' | 'free';

/**
 * The copy of the game that goes by `slug` that a person has now, or null.
 *
 * - `bought`: they paid for it, so they cannot buy it again (plan 6.1 step 3, AT-27), not while a
 *   dispute has it on hold either (Buyer Terms 17.3). A refunded one is gone: they can.
 * - `free`: a creator's, a playtester's or a review copy. It stands in nobody's way to buying the
 *   game: every streamer has one (9.2), and 6.2 has them pay the full price.
 */
export async function copyOf(
  sql: postgres.Sql | postgres.TransactionSql,
  userId: string,
  slug: string,
): Promise<Copy | null> {
  const [copy] = await sql<{ bought: boolean }[]>`
    SELECT e.kind = 'purchase' AS bought
    FROM entitlements e JOIN games g ON g.id = e.game_id
    WHERE e.user_id = ${userId} AND g.slug = ${slug}
      AND (e.status = 'active' OR (e.status = 'suspended' AND e.kind = 'purchase'))
    ORDER BY bought DESC
    LIMIT 1
  `;
  if (!copy) return null;
  return copy.bought ? 'bought' : 'free';
}

/** A build that somebody can download with a copy they have. */
export interface LibraryBuild {
  platform: ReleasePlatform;
  channel: ReleaseChannel;
  version: string;
  sizeBytes: number;
}

/** What came with a payment (plan 6.5). */
export interface BoughtCopy {
  /** `entitlements.id`, which `giveDownload` is asked with. */
  licenceId: string;
  /** The newest build for each system the game runs on. */
  builds: LibraryBuild[];
  /**
   * That the buyer gave up their right to withdraw for the download, and has not begun it: it ends
   * the right (`content/legal/withdrawal.md` 5.6, 5.7).
   */
  endsWithdrawal: boolean;
}

/** The copy that came with an order; null while there is none to download. */
export async function boughtCopy(sql: postgres.Sql, orderId: string): Promise<BoughtCopy | null> {
  const [copy] = await sql<{ licenceId: string; kind: LicenceKind; endsWithdrawal: boolean }[]>`
    SELECT e.id AS "licenceId", e.kind,
           o.withdrawal_consent_at IS NOT NULL AND NOT EXISTS (
             SELECT FROM downloads d WHERE d.entitlement_id = e.id) AS "endsWithdrawal"
    FROM entitlements e JOIN orders o ON o.id = e.order_id
    WHERE e.order_id = ${orderId} AND e.status = 'active'
  `;
  if (!copy) return null;
  const { licenceId, kind, endsWithdrawal } = copy;
  return { licenceId, endsWithdrawal, builds: await buildsFor(sql, licenceId, kind) };
}

/** The builds of a licence's game that a licence of its kind gets, the stable ones first. */
async function buildsFor(
  sql: postgres.Sql,
  licenceId: string,
  kind: LicenceKind,
): Promise<LibraryBuild[]> {
  const builds = await sql<(Omit<LibraryBuild, 'sizeBytes'> & { sizeBytes: string })[]>`
    SELECT DISTINCT ON (r.channel, r.platform)
           r.platform, r.channel, r.version, r.size_bytes::text AS "sizeBytes"
    FROM entitlements e JOIN releases r ON r.game_id = e.game_id
    WHERE e.id = ${licenceId} AND r.published_at IS NOT NULL
    ORDER BY r.channel DESC, r.platform DESC, r.manifest_seq DESC
  `;
  return builds
    .filter(({ channel }) => mayFollow(kind, channel))
    .map((build) => ({ ...build, sizeBytes: Number(build.sizeBytes) }));
}
